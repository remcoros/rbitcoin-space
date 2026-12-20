//! Keeps one network's difficulty-adjustment answer current. The tip comes from the Electrum
//! events the hub already follows; on each new tip (a block, a reorg, a reconnect) the first
//! blocks of this period and the last are read from Esplora, two small requests, and the result
//! is held in memory. Requests only read it (SECURITY.md rule 8). The arithmetic is
//! `engine::difficulty`; what the answer means is `docs/API.md`. Beside it the period's block
//! timestamps, for the home page's bars: one Electrum read of the period's headers after a
//! restart or a reorg, and none for a block that extends the last tip.

use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use bitcoin::params::{self, Params};
use bitcoin::{BlockHash, CompactTarget};
use engine::difficulty::{
    Block, Period, SHRINCSNET, TESTNET5, chain_times, interval, period_start,
};
use logging::events::{
    DifficultyBlockTimesRead, DifficultyComputed, DifficultyRefreshFailed, DifficultyRetried,
};
use node::electrum::{self, Tip};
use node::esplora::{Error, Esplora};
use tokio::sync::broadcast::error::{RecvError, TryRecvError};
use tokio::sync::{broadcast, watch};
use tokio::time::timeout_at;

use crate::NetworkContext;
use crate::config::Network;

/// The most headers the node answers one Electrum `blockchain.block.headers` call with.
const HEADERS_A_CALL: u32 = 2016;

/// After a failed refresh, the first retry; doubled on each failure up to [`RETRY_MAX`].
const RETRY_MIN: Duration = Duration::from_secs(1);
const RETRY_MAX: Duration = Duration::from_secs(60);

/// The latest answer, as of one tip.
#[derive(Debug, Clone, Copy)]
pub struct Answer {
    pub period: Period,
    /// The tip it was computed at.
    pub tip: BlockHash,
    pub computed: SystemTime,
}

/// The timestamps of the current period's blocks, as of one tip.
#[derive(Debug, Clone)]
pub struct Times {
    /// Height of the period's first block.
    pub start: u32,
    /// From the block before the period's first, or from the first when the period is the
    /// chain's first, to the tip.
    pub times: Arc<[u32]>,
    pub tip: BlockHash,
    pub tip_height: u32,
    pub computed: SystemTime,
}

impl Times {
    /// Whether `times` starts at the block before the period's first.
    pub fn before(&self) -> bool {
        self.start > 0
    }
}

/// One network's answer, written by [`run`] and read by request handlers.
#[derive(Debug)]
pub struct Difficulty {
    answer: watch::Sender<Option<Answer>>,
    times: watch::Sender<Option<Times>>,
}

impl Default for Difficulty {
    fn default() -> Self {
        Self {
            answer: watch::Sender::new(None),
            times: watch::Sender::new(None),
        }
    }
}

impl Difficulty {
    /// `None` until the first tip has been read.
    pub fn current(&self) -> Option<Answer> {
        *self.answer.borrow()
    }

    /// The period's block timestamps, as of the same tip as [`Difficulty::current`].
    pub fn times(&self) -> Option<Times> {
        self.times.borrow().clone()
    }
}

#[cfg(test)]
impl Difficulty {
    pub(crate) fn set(&self, a: Answer) {
        self.answer.send_replace(Some(a));
    }
}

/// Recomputes `ctx.difficulty` on every new tip until `events` ends. Bursts of blocks (catching
/// up after a restart) are coalesced into one refresh at the newest tip; a failed refresh keeps
/// the last answer and is retried with backoff.
pub async fn run(ctx: Arc<NetworkContext>, mut events: broadcast::Receiver<electrum::Event>) {
    let network = ctx.config.network;
    let mut streaks = Streaks::default();
    let mut retries = 0u32;
    loop {
        let retry = match refresh(&ctx).await {
            Ok(()) => {
                streaks = Streaks::default();
                retries = 0;
                None
            }
            // Expected during a burst of blocks: try again soon, or at the next tip, quietly.
            Err(Failure {
                stage,
                height,
                error: "tip_moved",
            }) => {
                streaks.reached(stage);
                retries = retries.saturating_add(1);
                if retries.is_power_of_two() {
                    logging::emit(&DifficultyRetried {
                        network: network.name(),
                        stage: stage.label(),
                        height,
                        retries,
                    });
                }
                Some(RETRY_MIN)
            }
            Err(Failure {
                stage,
                height,
                error,
            }) => {
                let failures = streaks.fail(stage);
                if failures.is_power_of_two() {
                    logging::emit(&DifficultyRefreshFailed {
                        network: network.name(),
                        stage: stage.label(),
                        height,
                        error,
                        failures,
                    });
                }
                Some(
                    RETRY_MIN
                        .saturating_mul(1 << (failures - 1).min(6))
                        .min(RETRY_MAX),
                )
            }
        };
        if !chain_changed(&mut events, retry.map(|after| Instant::now() + after)).await {
            return;
        }
        loop {
            match events.try_recv() {
                Err(TryRecvError::Closed) => return,
                Err(TryRecvError::Empty) => break,
                Ok(_) | Err(TryRecvError::Lagged(_)) => {}
            }
        }
    }
}

/// Waits until the chain changes (a block, a reorg, a reconnect, or events missed) or `deadline`
/// passes; with no deadline, only for the chain. A watched address or outpoint changing says
/// nothing about the chain, so it never cuts a backoff short. `false` once the events end.
async fn chain_changed(
    events: &mut broadcast::Receiver<electrum::Event>,
    deadline: Option<Instant>,
) -> bool {
    loop {
        let next = match deadline {
            None => events.recv().await,
            Some(d) => match timeout_at(d.into(), events.recv()).await {
                Ok(next) => next,
                Err(_) => return true,
            },
        };
        match next {
            Err(RecvError::Closed) => return false,
            Ok(electrum::Event::Status { .. }) => {}
            Ok(_) | Err(RecvError::Lagged(_)) => return true,
        }
    }
}

/// The two parts a refresh computes, in order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stage {
    /// The answer to `/api/v1/difficulty-adjustment`.
    Adjustment,
    /// The period's block times, read after the answer is published.
    BlockTimes,
}

impl Stage {
    fn label(self) -> &'static str {
        match self {
            Stage::Adjustment => "adjustment",
            Stage::BlockTimes => "block_times",
        }
    }
}

/// Failures in a row, per stage, so a streak of one never hides the other's first warning.
#[derive(Debug, Default)]
struct Streaks {
    adjustment: u32,
    block_times: u32,
}

impl Streaks {
    /// Notes that a refresh got as far as `stage`. The block times are read only once the answer
    /// is current, so reaching them, however they then end, ends the answer's streak.
    fn reached(&mut self, stage: Stage) {
        if stage == Stage::BlockTimes {
            self.adjustment = 0;
        }
    }

    /// Counts a failure of `stage` and returns its streak.
    fn fail(&mut self, stage: Stage) -> u32 {
        self.reached(stage);
        let streak = match stage {
            Stage::Adjustment => &mut self.adjustment,
            Stage::BlockTimes => &mut self.block_times,
        };
        *streak = streak.saturating_add(1);
        *streak
    }
}

/// Why a refresh failed: which part, at the tip of what height, and the error's label.
struct Failure {
    stage: Stage,
    height: u32,
    error: &'static str,
}

/// Recomputes the answer, then the period's timestamps, for whichever is not as of the tip.
async fn refresh(ctx: &NetworkContext) -> Result<(), Failure> {
    // Before the first connection there is nothing to compute; the first tip arrives as an event.
    let Some(tip) = ctx.electrum.tip() else {
        return Ok(());
    };
    if ctx.difficulty.current().is_none_or(|a| a.tip != tip.hash) {
        answer(ctx, &tip).await.map_err(|(height, error)| Failure {
            stage: Stage::Adjustment,
            height,
            error,
        })?;
    }
    // After the answer, so a failed read here never holds the answer back.
    if ctx.difficulty.times().is_none_or(|t| t.tip != tip.hash) {
        let start = period_start(params(ctx.config.network), tip.height);
        let times = period_times(ctx, start, &tip)
            .await
            .map_err(|error| Failure {
                stage: Stage::BlockTimes,
                height: tip.height,
                error,
            })?;
        ctx.difficulty.times.send_replace(Some(Times {
            start,
            times,
            tip: tip.hash,
            tip_height: tip.height,
            computed: SystemTime::now(),
        }));
    }
    Ok(())
}

/// Computes the answer at `tip`.
async fn answer(ctx: &NetworkContext, tip: &Tip) -> Result<(), (u32, &'static str)> {
    let started = Instant::now();
    let failed = |e| (tip.height, e);
    let network = ctx.config.network;
    let rules = params(network);
    let start = period_start(rules, tip.height);
    let first = if start == tip.height {
        Block {
            height: start,
            time: tip.header.time.into(),
            bits: tip.header.bits,
        }
    } else {
        fetch(&ctx.esplora, start, tip.hash).await.map_err(failed)?
    };
    let previous = match start.checked_sub(interval(rules)) {
        Some(height) => Some(
            fetch(&ctx.esplora, height, tip.hash)
                .await
                .map_err(failed)?,
        ),
        None => None,
    };
    let period = Period::new(rules, tip.height, tip.header.time.into(), first, previous)
        .map_err(|e| failed(e.label()))?;
    let computed = SystemTime::now();
    ctx.difficulty.answer.send_replace(Some(Answer {
        period,
        tip: tip.hash,
        computed,
    }));
    let estimate = period.estimate(unix_ms(computed));
    logging::emit(&DifficultyComputed {
        network: network.name(),
        height: tip.height,
        next_retarget_height: estimate.next_retarget_height,
        difficulty_change: estimate.difficulty_change,
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
    });
    Ok(())
}

/// The timestamps [`Times`] holds, for the period starting at `start` up to `tip`. A block that
/// extends the last tip in the same period adds its own; anything else reads the headers from
/// Electrum, [`HEADERS_A_CALL`] a call: one call where a period is 2016 blocks (the tip's own
/// comes with the tip), four on SHRINCSnet, whose period is 8064.
async fn period_times(
    ctx: &NetworkContext,
    start: u32,
    tip: &Tip,
) -> Result<Arc<[u32]>, &'static str> {
    if let Some(last) = ctx.difficulty.times()
        && last.start == start
        && last.tip == tip.header.prev_blockhash
    {
        return Ok(last
            .times
            .iter()
            .copied()
            .chain([tip.header.time])
            .collect());
    }
    let started = Instant::now();
    let from = start.saturating_sub(1);
    let count = tip.height.checked_sub(from).ok_or("wrong_height")?;
    let mut headers = Vec::new();
    let mut next = from;
    while next < tip.height {
        let ask = (tip.height - next).min(HEADERS_A_CALL);
        let page = ctx
            .electrum
            .block_headers(next, ask)
            .await
            .map_err(|e| match e {
                electrum::Error::Timeout => "timeout",
                electrum::Error::Disconnected => "disconnected",
                electrum::Error::Protocol(_) => "decode",
                _ => "unavailable",
            })?;
        // Fewer than asked: the chain is shorter than the tip said, so it moved.
        if page.len() != ask as usize {
            return Err("wrong_height");
        }
        headers.extend(page);
        next += ask;
    }
    // Headers from another branch than the tip's: the chain moved since the tip was taken.
    let times = chain_times(&headers, &tip.header).ok_or("tip_moved")?;
    logging::emit(&DifficultyBlockTimesRead {
        network: ctx.config.network.name(),
        height: tip.height,
        headers: count,
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
    });
    Ok(Arc::from(times))
}

/// The block at `height` on the chain whose tip is `tip`. A read stamped with another tip (a
/// block or reorg since the tip was taken) is refused, so blocks from two chains never mix.
async fn fetch(esplora: &Esplora, height: u32, tip: BlockHash) -> Result<Block, &'static str> {
    let read = esplora.blocks(Some(height)).await.map_err(|e| match e {
        Error::Timeout => "timeout",
        Error::ResponseTooBig => "response_too_big",
        Error::Decode(_) => "decode",
        Error::NotFound => "not_found",
        _ => "unavailable",
    })?;
    if read.tip.is_some_and(|t| t.hash != tip) {
        return Err("tip_moved");
    }
    let blocks = read.value;
    // Newest first, starting at `height`; a tip below it (a reorg in between) answers lower.
    let block = blocks
        .first()
        .filter(|b| b.height == height)
        .ok_or("wrong_height")?;
    Ok(Block {
        height,
        time: block.timestamp,
        bits: CompactTarget::from_consensus(block.bits),
    })
}

/// The network as rust-bitcoin names it, for address forms and the genesis block. It has no
/// Testnet 5, which uses testnet4's, as rbitcoin does; SHRINCSnet is a signet.
pub(crate) fn chain(network: Network) -> bitcoin::Network {
    match network {
        Network::Mainnet => bitcoin::Network::Bitcoin,
        Network::Signet | Network::Shrincsnet => bitcoin::Network::Signet,
        Network::Testnet4 | Network::Testnet5 => bitcoin::Network::Testnet4,
        Network::Regtest => bitcoin::Network::Regtest,
    }
}

/// The network's proof-of-work rules.
pub(crate) fn params(network: Network) -> &'static Params {
    match network {
        Network::Mainnet => &params::MAINNET,
        Network::Signet => &params::SIGNET,
        Network::Testnet4 => &params::TESTNET4,
        Network::Testnet5 => &TESTNET5,
        Network::Shrincsnet => &SHRINCSNET,
        Network::Regtest => &params::REGTEST,
    }
}

/// Unix milliseconds; 0 for a clock before 1970.
pub fn unix_ms(t: SystemTime) -> u64 {
    t.duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use bitcoin::OutPoint;
    use electrum::{Event, Status, Topic};
    use tokio::time::Instant;

    use super::*;

    fn status() -> Event {
        Event::Status {
            topic: Topic::Outpoint(OutPoint::null()),
            status: Status::ScriptHash(None),
        }
    }

    #[test]
    fn each_stage_keeps_its_own_streak() {
        let mut s = Streaks::default();
        assert_eq!(s.fail(Stage::BlockTimes), 1);
        assert_eq!(s.fail(Stage::BlockTimes), 2);
        // The answer's first failure after two of the block times is its first: it warns.
        assert_eq!(s.fail(Stage::Adjustment), 1);
        assert_eq!(s.fail(Stage::Adjustment), 2);
        // The block times keep counting where they were; their failure means the answer is current.
        assert_eq!(s.fail(Stage::BlockTimes), 3);
        assert_eq!(s.fail(Stage::Adjustment), 1);
    }

    #[test]
    fn reaching_the_block_times_ends_the_answers_streak_even_on_a_moved_tip() {
        let mut s = Streaks::default();
        assert_eq!(s.fail(Stage::Adjustment), 1);
        assert_eq!(s.fail(Stage::Adjustment), 2);
        // The answer is then computed, and the block times' read finds the tip moved.
        s.reached(Stage::BlockTimes);
        // A new streak: its first failure warns.
        assert_eq!(s.fail(Stage::Adjustment), 1);
        // A moved tip before the answer is computed does not end its streak.
        s.reached(Stage::Adjustment);
        assert_eq!(s.fail(Stage::Adjustment), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn status_events_never_cut_a_backoff_short() {
        let (tx, mut rx) = broadcast::channel(16);
        let started = Instant::now();
        let deadline = started + Duration::from_secs(8);
        let wait = tokio::spawn(async move {
            let changed = chain_changed(&mut rx, Some(deadline.into_std())).await;
            (changed, Instant::now())
        });
        // A watched address changes every second throughout the wait.
        for _ in 0..7 {
            tokio::time::sleep(Duration::from_secs(1)).await;
            tx.send(status()).unwrap();
        }
        let (changed, at) = wait.await.unwrap();
        assert!(changed);
        assert!(
            at - started >= Duration::from_secs(8),
            "woke after {:?}",
            at - started
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_chain_change_wakes_the_wait_at_once() {
        for event in [Event::Reorg { fork_height: 9 }, Event::Resynced] {
            let (tx, mut rx) = broadcast::channel(16);
            let started = Instant::now();
            let deadline = started + Duration::from_secs(60);
            let wait = tokio::spawn(async move {
                let changed = chain_changed(&mut rx, Some(deadline.into_std())).await;
                (changed, Instant::now())
            });
            tx.send(status()).unwrap();
            tokio::time::sleep(Duration::from_secs(2)).await;
            tx.send(event).unwrap();
            let (changed, at) = wait.await.unwrap();
            assert!(changed);
            assert_eq!(at - started, Duration::from_secs(2));
        }
        // Without a deadline, only the chain wakes it; a closed stream ends it.
        let (tx, mut rx) = broadcast::channel::<Event>(16);
        tx.send(status()).unwrap();
        drop(tx);
        assert!(!chain_changed(&mut rx, None).await);
    }
}
