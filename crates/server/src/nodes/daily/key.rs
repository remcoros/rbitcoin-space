//! Daily secrets stay on a separate private volume. Only keyed tags go to SQLite.
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};

use bitcoin::hashes::{Hash, HashEngine, Hmac, HmacEngine, sha256};

pub(super) struct Key {
    seed: [u8; 32],
    pub binding: [u8; 32],
}

#[derive(Clone)]
pub(crate) struct SamplingFiles {
    dir: PathBuf,
    data: PathBuf,
    network: &'static str,
}

impl SamplingFiles {
    pub fn new(dir: &Path, data: &Path, network: &'static str) -> Self {
        Self {
            dir: dir.to_owned(),
            data: data.to_owned(),
            network,
        }
    }

    fn key(&self) -> PathBuf {
        self.dir.join(format!("{}.sampling-key", self.network))
    }

    fn binding(&self) -> PathBuf {
        self.data.join(format!("{}.sampling-binding", self.network))
    }

    pub async fn revoke(&self) -> io::Result<()> {
        let files = self.clone();
        tokio::task::spawn_blocking(move || {
            // Invalidate the data-side copy even if the mounted key directory is a replacement.
            let revoked = remove(&files.binding(), &files.data);
            let _ = remove(&files.key(), &files.dir);
            revoked
        })
        .await?
    }

    pub(super) fn open(&self, observer: &str, day: u64, rotate: bool) -> io::Result<Key> {
        let path = self.key();
        let stamp = day.to_be_bytes();
        let derive = |seed: [u8; 32]| {
            let mut mac = HmacEngine::<sha256::Hash>::new(&seed);
            mac.input(format!("peer-sampling/{}/{day}/{observer}", self.network).as_bytes());
            Key {
                seed,
                binding: Hmac::from_engine(mac).to_byte_array(),
            }
        };
        if let Some(bytes) = read::<40>(&path)?
            && !rotate
            && let Some(seed) = bytes.strip_prefix(&stamp)
            && let Ok(seed) = seed.try_into()
        {
            let key = derive(seed);
            if read(&self.binding())? == Some(key.binding) {
                return Ok(key);
            }
        }
        // Only a freshly generated secret can install a binding. Never reinstate an old one.
        let mut seed = [0; 32];
        File::open("/dev/urandom")?.read_exact(&mut seed)?;
        let key = derive(seed);
        replace(&path, &self.dir, &[&stamp, &seed])?;
        replace(&self.binding(), &self.data, &[&key.binding])?;
        Ok(key)
    }
}

fn read<const N: usize>(path: &Path) -> io::Result<Option<[u8; N]>> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => meta,
        Ok(_) => return Err(io::ErrorKind::InvalidData.into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    #[cfg(unix)]
    if std::os::unix::fs::PermissionsExt::mode(&meta.permissions()) & 0o077 != 0 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    if meta.len() != N as u64 {
        return Ok(None);
    }
    let mut bytes = [0; N];
    File::open(path)?.read_exact(&mut bytes)?;
    Ok(Some(bytes))
}

fn remove(path: &Path, dir: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
        _ => (),
    }
    File::open(dir)?.sync_all()
}

fn replace(path: &Path, dir: &Path, parts: &[&[u8]]) -> io::Result<()> {
    let tmp = path.with_added_extension("tmp");
    match fs::remove_file(&tmp) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
        _ => (),
    }
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&tmp)?;
    for part in parts {
        file.write_all(part)?;
    }
    file.sync_all()?;
    fs::rename(tmp, path)?;
    File::open(dir)?.sync_all()
}

impl Key {
    pub fn tag(&self, addr: SocketAddr) -> [u8; 32] {
        let mut mac = HmacEngine::<sha256::Hash>::new(&self.seed);
        mac.input(&self.binding);
        match addr.ip() {
            IpAddr::V4(ip) => mac.input(&ip.octets()),
            IpAddr::V6(ip) => mac.input(&ip.octets()),
        }
        mac.input(&addr.port().to_be_bytes());
        Hmac::from_engine(mac).to_byte_array()
    }
}
