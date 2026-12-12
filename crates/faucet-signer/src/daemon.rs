use std::{
    env, fs,
    os::unix::fs::{FileTypeExt, PermissionsExt},
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use faucet_protocol::{Reply, Request, SignerConfig};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{UnixListener, UnixStream},
    task::JoinSet,
    time::{Instant, MissedTickBehavior, interval_at, timeout, timeout_at},
};

use crate::{Chain, Error, Result, Signer, admin::Command, node::Node, open, validate};

fn bind(path: &str) -> Result<UnixListener> {
    if let Ok(info) = fs::symlink_metadata(path) {
        if !info.file_type().is_socket() || std::os::unix::net::UnixStream::connect(path).is_ok() {
            return Err(Error::Busy);
        }
        fs::remove_file(path)?;
    }
    let socket = UnixListener::bind(path)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o660))?;
    Ok(socket)
}

pub fn now() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Error::Policy)?
        .as_secs())
}

enum Incoming {
    Web(Request),
    Admin(Command),
}

async fn read(mut socket: UnixStream, admin: bool) -> Option<(UnixStream, Instant, Incoming)> {
    let deadline = Instant::now() + Duration::from_secs(7);
    let mut line = Vec::new();
    let mut input = BufReader::new((&mut socket).take(4096));
    timeout(Duration::from_secs(2), input.read_until(b'\n', &mut line))
        .await
        .ok()?
        .ok()?;
    if line.last() != Some(&b'\n') {
        return None;
    }
    let command = if admin {
        Incoming::Admin(serde_json::from_slice(&line).ok()?)
    } else {
        Incoming::Web(serde_json::from_slice(&line).ok()?)
    };
    Some((socket, deadline, command))
}

pub(super) async fn web_reply<N: Chain>(
    signer: &mut Signer<N>,
    request: Request,
    now: u64,
    deadline: Instant,
) -> Reply {
    // A claim may already be durable at cancellation. Only a refusal
    // before dispatch is safe to present as an invitation to try again.
    let expired = if matches!(request, Request::Claim { .. }) {
        Error::Node
    } else {
        Error::Busy
    };
    timeout_at(deadline, signer.handle(request, now))
        .await
        .unwrap_or(Err(expired))
        .unwrap_or_else(|e| Reply {
            problem: Some(e.code().to_owned()),
            ..Reply::default()
        })
}

async fn respond<N: Chain>(
    signer: &mut Signer<N>,
    mut socket: UnixStream,
    deadline: Instant,
    command: Incoming,
) -> Result<()> {
    if deadline <= Instant::now() {
        return Ok(());
    }
    let now = now()?;
    let value: Value = match command {
        Incoming::Web(r) => {
            let response = web_reply(signer, r, now, deadline).await;
            serde_json::to_value(response).map_err(|_| Error::Policy)?
        }
        Incoming::Admin(r) => timeout_at(deadline, signer.admin(r, now))
            .await
            .unwrap_or(Err(Error::Busy))
            .unwrap_or_else(|e| json!({"error":e.code()})),
    };
    let mut line = serde_json::to_vec(&value).map_err(|_| Error::Policy)?;
    line.push(b'\n');
    if line.len() <= 65_536 {
        let _ = timeout(Duration::from_secs(1), socket.write_all(&line)).await;
    }
    Ok(())
}

pub async fn run() -> Result<()> {
    let regtest = match env::var("FAUCET_REGTEST") {
        Ok(v) if v == "1" && cfg!(feature = "regtest") => true,
        Err(env::VarError::NotPresent) => false,
        _ => return Err(Error::Policy),
    };
    let args: Vec<_> = env::args_os().skip(1).collect();
    if let [cmd, dir] = args.as_slice()
        && cmd == "init"
    {
        open(Path::new(dir), true, regtest)?;
        return Ok(());
    }
    if matches!(args.as_slice(), [cmd] if cmd == "rpc-reader") {
        return super::reader::run().await;
    }
    if !args.is_empty() {
        return Err(Error::Policy);
    }
    let config = env::var_os("FAUCET_SIGNER_CONFIG").ok_or(Error::Policy)?;
    let mut cfg: SignerConfig =
        serde_json::from_slice(&fs::read(config)?).map_err(|_| Error::Policy)?;
    validate(&cfg)?;
    let node = Node::open(&cfg, regtest)?;
    let (_lock, wallet, db) = open(Path::new(&cfg.wallet_dir), false, regtest)?;
    super::admin::apply_pause(&mut cfg)?;
    let admin = bind(&cfg.admin_socket)?;
    let web = bind(&cfg.socket)?;
    let mut signer = Signer::new(cfg, node, wallet, db);
    let mut readers = JoinSet::new();
    let mut poll = interval_at(Instant::now(), Duration::from_secs(10));
    let minute = Duration::from_secs(60);
    let mut maintenance = interval_at(Instant::now() + minute, minute);
    poll.set_missed_tick_behavior(MissedTickBehavior::Delay);
    maintenance.set_missed_tick_behavior(MissedTickBehavior::Delay);
    // Reads can overlap. Only this loop owns the signer, from selection through submission.
    loop {
        tokio::select! {
            client = admin.accept(), if readers.len()<18 => { readers.spawn(read(client?.0,true)); }
            client = web.accept(), if readers.len()<16 => { readers.spawn(read(client?.0,false)); }
            Some(result) = readers.join_next() => {
                if let Ok(Some((socket,deadline,command))) = result {
                    respond(&mut signer,socket,deadline,command).await?;
                }
            }
            _ = poll.tick() => {
                let _ = signer.reconcile(now()?,false).await;
            }
            _ = maintenance.tick() => {
                let _ = timeout(Duration::from_secs(5),signer.maintain(now()?)).await;
            }
        }
    }
}
