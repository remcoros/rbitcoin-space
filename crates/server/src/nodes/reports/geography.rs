//! Keep full rankings only for the three snapshots a comparison can show.
use axum::body::Bytes;
use engine::history::DAY;
use engine::peers::{BOOK_INTERVAL, BookPoint};
use node::rpc::{Distribution, Geography};
use serde::Serialize;

#[derive(Serialize)]
struct Concentration {
    total: u64,
    countries: usize,
    unknown_country: u32,
    unknown_network: u32,
    top_country: u32,
    top_five_countries: u64,
    top_network: u32,
    top_five_networks: u64,
}

fn summarize(d: &Distribution, total: u64) -> Concentration {
    let mut countries: Vec<_> = d.countries.values().copied().collect();
    countries.sort_unstable_by(|a, b| b.cmp(a));
    Concentration {
        total,
        countries: countries.len(),
        unknown_country: d.unknown_country,
        unknown_network: d.unknown_network,
        top_country: countries.first().copied().unwrap_or_default(),
        top_five_countries: countries.into_iter().take(5).map(u64::from).sum(),
        top_network: d.networks.first().map_or(0, |n| n.count),
        top_five_networks: d.networks.iter().take(5).map(|n| u64::from(n.count)).sum(),
    }
}

#[derive(Clone, Copy, Serialize)]
struct Observation {
    time: u64,
    observers: u32,
    reporting: u32,
}

#[derive(Serialize)]
struct Point {
    #[serde(flatten)]
    at: Observation,
    edition: String,
    known: Concentration,
    reached: Concentration,
}

#[derive(Serialize)]
struct Snapshot {
    #[serde(flatten)]
    at: Observation,
    #[serde(flatten)]
    geography: Geography,
}

#[derive(Default)]
pub(super) struct History {
    latest: Option<Snapshot>,
    day_ago: Option<Snapshot>,
    week_ago: Option<Snapshot>,
    points: Vec<Point>,
}

impl History {
    pub(super) fn new(rows: &[BookPoint]) -> Self {
        let mut history = Self::default();
        for row in rows.iter().rev() {
            let (Some(c), Some(geo)) = (&row.coverage, row.geography()) else {
                continue;
            };
            let at = Observation {
                time: row.time,
                observers: c.observers,
                reporting: c.reporting,
            };
            history.points.push(Point {
                at,
                edition: geo.edition.clone(),
                known: summarize(&geo.known, u64::from(c.known)),
                reached: summarize(
                    &geo.reached,
                    u64::from(c.reached_v4) + u64::from(c.reached_v6),
                ),
            });
            let snapshot = Snapshot { at, geography: geo };
            let Some(last) = &history.latest else {
                history.latest = Some(snapshot);
                continue;
            };
            let age = (last.at.time / BOOK_INTERVAL).saturating_sub(at.time / BOOK_INTERVAL);
            if age == DAY / BOOK_INTERVAL {
                history.day_ago = Some(snapshot);
            } else if age == 7 * DAY / BOOK_INTERVAL {
                history.week_ago = Some(snapshot);
            }
        }
        history.points.reverse();
        history
    }

    pub(super) fn encode(
        &self,
        from: u64,
        expected: u64,
        as_of: u64,
    ) -> Result<Bytes, serde_json::Error> {
        #[derive(Serialize)]
        struct Report<'a> {
            interval: u64,
            from: u64,
            expected: u64,
            as_of: u64,
            latest: Option<&'a Snapshot>,
            day_ago: Option<&'a Snapshot>,
            week_ago: Option<&'a Snapshot>,
            points: &'a [Point],
        }
        let first = self.points.partition_point(|p| p.at.time < from);
        let points = self.points.get(first..).unwrap_or_default();
        let latest = self.latest.as_ref().filter(|_| !points.is_empty());
        let report = Report {
            interval: BOOK_INTERVAL,
            from,
            expected,
            as_of,
            latest,
            day_ago: latest.and(self.day_ago.as_ref()),
            week_ago: latest.and(self.week_ago.as_ref()),
            points,
        };
        serde_json::to_vec(&report).map(Bytes::from)
    }
}
