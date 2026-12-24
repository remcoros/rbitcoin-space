//! The current UTC day's optional restart checkpoint. No addresses or keys cross this boundary.
use crate::store::{self, Read, Sql, params};

pub const CAPACITY: usize = 65_536;

#[derive(Clone)]
pub struct Endpoint {
    pub tag: [u8; 32],
    pub ipv4: bool,
    pub client: String,
}

pub struct Checkpoint {
    pub binding: [u8; 32],
    pub first: i64,
    // One 60-bit mask per UTC hour.
    pub minutes: [u64; 24],
    pub ipv4: u32,
    pub ipv6: u32,
    /// All entries on restore, only new or changed ones on write.
    pub endpoints: Vec<Endpoint>,
    pub reset: bool,
}

pub async fn load(
    store: &store::Store,
    binding: [u8; 32],
) -> Result<Option<Checkpoint>, store::Error> {
    store
        .read(Read::PeerSampling, move |sql| {
            let mut stmt = sql.prepare(
                "SELECT first, minutes, ipv4, ipv6 FROM peer_sampling_window WHERE binding = ?1",
            )?;
            // Keep the first cursor open for a consistent SQLite snapshot across both reads.
            let mut rows = stmt.query([binding])?;
            let Some(row) = rows.next()? else {
                return Ok(None);
            };
            let bytes: [u8; 192] = row.get(1)?;
            let mut minutes = [0; 24];
            for (hour, chunk) in minutes.iter_mut().zip(bytes.as_chunks::<8>().0) {
                *hour = u64::from_le_bytes(*chunk);
            }
            let endpoints = sql
                .prepare("SELECT tag, ipv4, client FROM peer_sampling_endpoints LIMIT ?1")?
                .query_map([CAPACITY as i64 + 1], |r| {
                    Ok(Endpoint {
                        tag: r.get(0)?,
                        ipv4: r.get(1)?,
                        client: r.get(2)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(Some(Checkpoint {
                binding,
                first: row.get(0)?,
                minutes,
                ipv4: row.get(2)?,
                ipv6: row.get(3)?,
                endpoints,
                reset: false,
            }))
        })
        .await
}

pub(super) fn save(sql: &Sql, state: Option<Checkpoint>) -> Result<(), store::Error> {
    if state.as_ref().is_none_or(|s| s.reset) {
        sql.prepare("DELETE FROM peer_sampling_endpoints")?
            .execute([])?;
        sql.prepare("DELETE FROM peer_sampling_window")?
            .execute([])?;
    }
    let Some(state) = state else { return Ok(()) };
    let minutes = state.minutes.map(u64::to_le_bytes);
    sql.prepare(
        "INSERT INTO peer_sampling_window (id, binding, first, minutes, ipv4, ipv6)
                 VALUES (1, ?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(id) DO UPDATE SET binding=excluded.binding, first=excluded.first,
                    minutes=excluded.minutes, ipv4=excluded.ipv4, ipv6=excluded.ipv6",
    )?
    .execute(params![
        state.binding,
        state.first,
        minutes.as_flattened(),
        state.ipv4,
        state.ipv6
    ])?;
    if !state.endpoints.is_empty() {
        let mut stmt = sql.prepare(
            "INSERT INTO peer_sampling_endpoints (tag, ipv4, client) VALUES (?1, ?2, ?3)
             ON CONFLICT(tag) DO UPDATE SET client=excluded.client",
        )?;
        for e in state.endpoints {
            stmt.execute(params![e.tag, e.ipv4, e.client])?;
        }
    }
    Ok(())
}
