//! A Tor v3 service's name, from its key.
//!
//! Peers advertise a service by its 32-byte public key (BIP 155), and Tor is asked for it by
//! name: the key, a two-byte checksum and a version byte, in base32, then `.onion` (rend-spec-v3,
//! "Encoding onion addresses"). The checksum is SHA3-256, which nothing else in the tree has, so
//! it is written here: one short permutation against a new dependency and the crates under it.

/// The service's version, the last byte of every v3 name.
const VERSION: u8 = 3;
/// SHA3-256 absorbs this many bytes between permutations (FIPS 202: 1600 bits less twice the
/// digest's 256).
const RATE: usize = 136;
/// The round constants of Keccak-f[1600] (FIPS 202, section 3.2.5).
const ROUND: [u64; 24] = [
    0x0000_0000_0000_0001,
    0x0000_0000_0000_8082,
    0x8000_0000_0000_808a,
    0x8000_0000_8000_8000,
    0x0000_0000_0000_808b,
    0x0000_0000_8000_0001,
    0x8000_0000_8000_8081,
    0x8000_0000_0000_8009,
    0x0000_0000_0000_008a,
    0x0000_0000_0000_0088,
    0x0000_0000_8000_8009,
    0x0000_0000_8000_000a,
    0x0000_0000_8000_808b,
    0x8000_0000_0000_008b,
    0x8000_0000_0000_8089,
    0x8000_0000_0000_8003,
    0x8000_0000_0000_8002,
    0x8000_0000_0000_0080,
    0x0000_0000_0000_800a,
    0x8000_0000_8000_000a,
    0x8000_0000_8000_8081,
    0x8000_0000_0000_8080,
    0x0000_0000_8000_0001,
    0x8000_0000_8000_8008,
];
/// How far each lane turns, and the lane it moves to, in the order the walk visits them.
const TURN: [u32; 24] = [
    1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14, 27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44,
];
const MOVE: [usize; 24] = [
    10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4, 15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1,
];

/// `<56 characters>.onion`, the name Tor knows the service with this key by.
pub(crate) fn name(key: &[u8; 32]) -> String {
    let mut checked = Vec::with_capacity(48);
    checked.extend_from_slice(b".onion checksum");
    checked.extend_from_slice(key);
    checked.push(VERSION);
    let digest = sha3_256(&checked);
    let mut address = Vec::with_capacity(35);
    address.extend_from_slice(key);
    address.extend(digest.iter().take(2));
    address.push(VERSION);
    let mut name = base32(&address);
    name.push_str(".onion");
    name
}

/// RFC 4648 base32 in lower case, without padding: Tor's names are a whole number of groups.
fn base32(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";
    let mut out = String::with_capacity(bytes.len().div_ceil(5) * 8);
    let (mut bits, mut held) = (0u32, 0u32);
    for &byte in bytes {
        bits = (bits << 8) | u32::from(byte);
        held += 8;
        while held >= 5 {
            held -= 5;
            let digit = ALPHABET.get(((bits >> held) & 31) as usize);
            out.extend(digit.map(|&d| char::from(d)));
        }
    }
    if held > 0 {
        let digit = ALPHABET.get(((bits << (5 - held)) & 31) as usize);
        out.extend(digit.map(|&d| char::from(d)));
    }
    out
}

fn sha3_256(input: &[u8]) -> [u8; 32] {
    let mut state = [0u64; 25];
    let (blocks, rest) = input.as_chunks::<RATE>();
    for block in blocks {
        absorb(&mut state, block);
        permute(&mut state);
    }
    // The last block: what is left, SHA-3's two domain bits and the padding's first bit, then
    // the padding's last bit at the end of the block.
    let mut last = [0u8; RATE];
    for (to, from) in last.iter_mut().zip(rest) {
        *to = *from;
    }
    if let Some(byte) = last.get_mut(rest.len()) {
        *byte = 0x06;
    }
    if let Some(byte) = last.last_mut() {
        *byte |= 0x80;
    }
    absorb(&mut state, &last);
    permute(&mut state);
    let mut digest = [0u8; 32];
    for (out, lane) in digest.as_chunks_mut::<8>().0.iter_mut().zip(state) {
        *out = lane.to_le_bytes();
    }
    digest
}

fn absorb(state: &mut [u64; 25], block: &[u8; RATE]) {
    for (lane, word) in state.iter_mut().zip(block.as_chunks::<8>().0) {
        *lane ^= u64::from_le_bytes(*word);
    }
}

/// Keccak-f[1600]: theta, rho and pi, chi and iota, twenty-four times.
// Every index is into the 25 lanes or a row of five, from loop bounds and the tables above:
// none comes from the input.
#[allow(clippy::indexing_slicing)]
fn permute(state: &mut [u64; 25]) {
    for constant in ROUND {
        let mut column = [0u64; 5];
        for (x, parity) in column.iter_mut().enumerate() {
            *parity = state[x] ^ state[x + 5] ^ state[x + 10] ^ state[x + 15] ^ state[x + 20];
        }
        for x in 0..5 {
            let mix = column[(x + 4) % 5] ^ column[(x + 1) % 5].rotate_left(1);
            for y in 0..5 {
                state[5 * y + x] ^= mix;
            }
        }
        let mut carried = state[1];
        for (to, turn) in MOVE.into_iter().zip(TURN) {
            let next = state[to];
            state[to] = carried.rotate_left(turn);
            carried = next;
        }
        for y in 0..5 {
            let mut row = [0u64; 5];
            row.copy_from_slice(&state[5 * y..5 * y + 5]);
            for x in 0..5 {
                state[5 * y + x] = row[x] ^ (!row[(x + 1) % 5] & row[(x + 2) % 5]);
            }
        }
        state[0] ^= constant;
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::indexing_slicing)]
    use super::*;

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    fn unhex(text: &str) -> Vec<u8> {
        (0..text.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap())
            .collect()
    }

    // The first two are FIPS 202's own examples; the rest were computed with CPython's hashlib,
    // and sit either side of a block's end, where the padding has one byte or a block to itself.
    #[test]
    fn sha3_256_matches_the_standard_on_every_block_shape() {
        let bytes: Vec<u8> = (0..200).collect();
        for (input, digest) in [
            (
                &b""[..],
                "a7ffc6f8bf1ed76651c14756a061d662f580ff4de43b49fa82d80a4b80f8434a",
            ),
            (
                b"abc",
                "3a985da74fe225b2045c172d6bd390bd855f086e3e9d525b46bfe24511431532",
            ),
            (
                &[b'a'; 135],
                "8094bb53c44cfb1e67b7c30447f9a1c33696d2463ecc1d9c92538913392843c9",
            ),
            (
                &[b'a'; 136],
                "3fc5559f14db8e453a0a3091edbd2bc25e11528d81c66fa570a4efdcc2695ee1",
            ),
            (
                &bytes,
                "5f728f63bf5ee48c77f453c0490398fa645b8d4c4e56be9a41cfec344d6ca899",
            ),
        ] {
            assert_eq!(hex(&sha3_256(input)), digest, "{} bytes", input.len());
        }
    }

    #[test]
    fn a_key_is_named_as_tor_names_it() {
        // A public service's key, taken from its published name, gives that name back.
        let key: [u8; 32] =
            unhex("1d04a1d04a338c6e6ae970bfabee49049d6702250984ca950c01673f4ec034ad")
                .try_into()
                .unwrap();
        assert_eq!(
            name(&key),
            "duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion"
        );
        let counted: Vec<u8> = (0..32).collect();
        assert_eq!(
            name(&counted.try_into().unwrap()),
            "aaaqeayeaudaocajbifqydiob4ibceqtcqkrmfyydenbwha5dyp3kead.onion"
        );
    }

    #[test]
    fn base32_keeps_the_bits_of_a_part_group() {
        assert_eq!(base32(b""), "");
        assert_eq!(base32(b"f"), "my");
        assert_eq!(base32(b"fo"), "mzxq");
        assert_eq!(base32(b"foobar"), "mzxw6ytboi");
    }
}
