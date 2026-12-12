//! A single BIP86 wallet with separate keys for public returns and change.

use std::{
    fs::{File, OpenOptions},
    io::{Read, Write},
    iter::repeat_n,
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::Path,
};

use bitcoin::{
    Address, Amount, Network, OutPoint, Script, ScriptBuf, Sequence, Transaction, TxIn, TxOut,
    Witness, absolute,
    bip32::{DerivationPath, Xpriv},
    hashes::{Hash, sha256},
    key::{TapTweak, TweakedKeypair},
    secp256k1::{Message, Secp256k1, XOnlyPublicKey},
    sighash::{Prevouts, SighashCache, TapSighashType},
    taproot,
    transaction::{InputWeightPrediction, Version, predict_weight},
};

use crate::{Error, Result};

pub const MIN_COIN: u64 = 1_000;
pub const MAX_INPUTS: usize = 128;
const MAX_RESERVES: u8 = 16;
const TAPROOT_LEN: usize = 34;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Coin {
    pub outpoint: OutPoint,
    pub value: u64,
    pub confirmed: bool,
    pub change: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Target {
    Pay {
        script: ScriptBuf,
        amount: u64,
        reserves: u8,
    },
    Split(u8),
    Sweep(ScriptBuf),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Fees {
    pub rate: u64,
    pub max_rate: u64,
    pub max_fee: u64,
}

impl Fees {
    fn bounds(self, inputs: usize, outputs: impl IntoIterator<Item = usize>) -> Result<(u64, u64)> {
        if !(1..=MAX_INPUTS).contains(&inputs) {
            return Err(Error::Funds);
        }
        let prediction = InputWeightPrediction::P2TR_KEY_DEFAULT_SIGHASH;
        let size = predict_weight(repeat_n(prediction, inputs), outputs).to_vbytes_ceil();
        let fee = size.checked_mul(self.rate).ok_or(Error::Fee)?;
        let cap = self.max_fee.min(size.saturating_mul(self.max_rate));
        if fee == 0 || fee > cap {
            return Err(Error::Fee);
        }
        Ok((fee, cap))
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Signed {
    pub tx: Transaction,
    pub fee: u64,
    pub change: Vec<Coin>,
}

pub struct Wallet {
    receive: TweakedKeypair,
    change: TweakedKeypair,
    encoding: Network,
}

impl Wallet {
    pub fn open(path: &Path, create: bool, regtest: bool) -> Result<Self> {
        if regtest && !cfg!(feature = "regtest") {
            return Err(Error::Identity);
        }
        let mut seed = [0; 32];
        let mut checksum = [0; 32];
        if create {
            File::open("/dev/urandom")?.read_exact(&mut seed)?;
        } else {
            let mut file = File::open(path).map_err(|_| Error::Identity)?;
            let info = file.metadata()?;
            if !info.is_file() || info.len() != 64 || info.permissions().mode() & 0o077 != 0 {
                return Err(Error::Identity);
            }
            file.read_exact(&mut seed)?;
            file.read_exact(&mut checksum)?;
        }

        let wallet = Self::derive(&seed, regtest)?;
        // Binds the backup to the expected network and derivation, catching a damaged seed.
        let expected = sha256::Hash::hash(wallet.address().as_bytes()).to_byte_array();
        if create {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(path)?;
            file.write_all(&seed)?;
            file.write_all(&expected)?;
            file.sync_all()?;
            if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
                File::open(dir)?.sync_all()?;
            }
        } else if checksum != expected {
            return Err(Error::Identity);
        }
        Ok(wallet)
    }

    fn derive(seed: &[u8; 32], regtest: bool) -> Result<Self> {
        // Testnet5 shares tb1 encoding with Testnet4. The node checks the actual genesis.
        let encoding = if regtest {
            Network::Regtest
        } else {
            Network::Testnet4
        };
        let secp = Secp256k1::new();
        let master = Xpriv::new_master(encoding, seed).map_err(|_| Error::Identity)?;
        let key = |path: &str| -> Result<TweakedKeypair> {
            let path: DerivationPath = path.parse().map_err(|_| Error::Identity)?;
            let child = master
                .derive_priv(&secp, &path)
                .map_err(|_| Error::Identity)?;
            Ok(child.to_keypair(&secp).tap_tweak(&secp, None))
        };
        Ok(Self {
            receive: key("m/86'/1'/0'/0/0")?,
            change: key("m/86'/1'/0'/1/0")?,
            encoding,
        })
    }

    #[cfg(test)]
    pub fn test_wallet() -> Result<Self> {
        Self::derive(&[42; 32], false)
    }

    pub fn address(&self) -> String {
        Address::p2tr_tweaked(self.receive.public_parts().0, self.encoding).to_string()
    }

    pub fn script(&self) -> ScriptBuf {
        ScriptBuf::new_p2tr_tweaked(self.receive.public_parts().0)
    }

    pub fn change_script(&self) -> ScriptBuf {
        ScriptBuf::new_p2tr_tweaked(self.change.public_parts().0)
    }

    pub fn destination(&self, address: &str) -> Result<ScriptBuf> {
        if address.len() > 90 {
            return Err(Error::Destination);
        }
        let script = address
            .trim()
            .parse::<Address<_>>()
            .and_then(|addr| addr.require_network(self.encoding))
            .map_err(|_| Error::Destination)?
            .script_pubkey();
        self.check_destination(&script)?;
        Ok(script)
    }

    fn check_destination(&self, script: &Script) -> Result<()> {
        let taproot = script.is_p2tr()
            && script
                .as_bytes()
                .get(2..)
                .is_some_and(|key| XOnlyPublicKey::from_slice(key).is_ok());
        if !(script.is_p2wpkh() || script.is_p2wsh() || taproot)
            || script == self.script().as_script()
            || script == self.change_script().as_script()
        {
            return Err(Error::Destination);
        }
        Ok(())
    }

    pub fn pair_fee(script_len: usize, fees: Fees) -> Result<u64> {
        Ok(fees.bounds(2, [script_len])?.0)
    }

    pub fn usable_reserve(value: u64, payout: u64, fees: Fees) -> bool {
        value.checked_sub(payout).is_some_and(|available| {
            [22, TAPROOT_LEN]
                .into_iter()
                .all(|len| single_change(1, available, len, fees).is_ok())
        })
    }

    pub fn split_count(value: u64, payout: u64, target: u8, fees: Fees) -> Result<Option<u8>> {
        for count in (2..=target.min(MAX_RESERVES)).rev() {
            match split_value(1, value, count, fees) {
                Ok((_, total)) if usable_parts(total, count, payout, fees) => {
                    return Ok(Some(count));
                }
                Err(Error::Fee) if count == 2 => return Err(Error::Fee),
                _ => {}
            }
        }
        Ok(None)
    }

    pub fn payout_possible(
        inputs: usize,
        total: u64,
        amount: u64,
        script_len: usize,
        reserves: u8,
        fees: Fees,
    ) -> Result<()> {
        let available = total.checked_sub(amount).ok_or(Error::Funds)?;
        payout_change(inputs, available, amount, script_len, reserves, fees).map(|_| ())
    }

    pub fn preview_sweep(&self, inputs: &[Coin], script: ScriptBuf, fees: Fees) -> Result<Signed> {
        self.plan(inputs, Target::Sweep(script), fees)
            .map(|(plan, _)| plan)
    }

    pub fn build(&self, inputs: &[Coin], target: Target, fees: Fees) -> Result<Signed> {
        let (mut signed, coins) = self.plan(inputs, target, fees)?;
        let prevouts: Vec<_> = coins
            .iter()
            .map(|coin| TxOut {
                value: Amount::from_sat(coin.value),
                script_pubkey: if coin.change {
                    self.change_script()
                } else {
                    self.script()
                },
            })
            .collect();
        let secp = Secp256k1::new();
        let mut cache = SighashCache::new(&mut signed.tx);
        let sighash_type = TapSighashType::Default;
        for (index, coin) in coins.iter().enumerate() {
            let sighash = cache
                .taproot_key_spend_signature_hash(index, &Prevouts::All(&prevouts), sighash_type)
                .map_err(|_| Error::Identity)?;
            let key = if coin.change {
                &self.change
            } else {
                &self.receive
            };
            let signature =
                secp.sign_schnorr_no_aux_rand(&Message::from(sighash), key.as_keypair());
            *cache.witness_mut(index).ok_or(Error::Identity)? =
                Witness::p2tr_key_spend(&taproot::Signature {
                    signature,
                    sighash_type,
                });
        }
        let size = signed.tx.vsize() as u64;
        if signed.fee > fees.max_fee
            || signed.fee > size.saturating_mul(fees.max_rate)
            || signed.fee < size.saturating_mul(fees.rate)
        {
            return Err(Error::Fee);
        }
        Ok(signed)
    }

    fn plan(&self, inputs: &[Coin], target: Target, fees: Fees) -> Result<(Signed, Vec<Coin>)> {
        if !(1..=MAX_INPUTS).contains(&inputs.len()) {
            return Err(Error::Funds);
        }
        let mut coins = inputs.to_vec();
        coins.sort_unstable_by_key(|coin| coin.outpoint);
        if coins
            .chunk_by(|a, b| a.outpoint == b.outpoint)
            .any(|group| group.len() != 1)
        {
            return Err(Error::Funds);
        }
        let mut total = 0u64;
        // A single payout may extend one journaled parent. Splits, sweeps and
        // multi-input payouts only ever use confirmed outputs.
        let extend_parent = matches!(target, Target::Pay { .. }) && inputs.len() == 1;
        for coin in &coins {
            if coin.value < MIN_COIN
                || coin.outpoint.is_null()
                || (!coin.confirmed && !(coin.change && extend_parent))
            {
                return Err(Error::Funds);
            }
            total = total
                .checked_add(coin.value)
                .filter(|n| *n <= Amount::MAX_MONEY.to_sat())
                .ok_or(Error::Funds)?;
        }
        let mut tx = Transaction {
            version: Version::TWO,
            lock_time: absolute::LockTime::ZERO,
            input: coins
                .iter()
                .map(|coin| TxIn {
                    previous_output: coin.outpoint,
                    sequence: Sequence::MAX,
                    ..TxIn::default()
                })
                .collect(),
            output: vec![],
        };
        let (fee, count, remainder) = match target {
            Target::Pay {
                script,
                amount,
                reserves,
            } => {
                self.check_destination(&script)?;
                let available = total.checked_sub(amount).ok_or(Error::Funds)?;
                let result = payout_change(
                    inputs.len(),
                    available,
                    amount,
                    script.len(),
                    reserves,
                    fees,
                )?;
                tx.output.push(TxOut {
                    value: Amount::from_sat(amount),
                    script_pubkey: script,
                });
                result
            }
            Target::Split(count) => {
                if !(2..=MAX_RESERVES).contains(&count) {
                    return Err(Error::Policy);
                }
                let (fee, remainder) = split_value(inputs.len(), total, count, fees)?;
                (fee, count, remainder)
            }
            Target::Sweep(script) => {
                self.check_destination(&script)?;
                let fee = fees.bounds(inputs.len(), [script.len()])?.0;
                let net = total
                    .checked_sub(fee)
                    .filter(|n| *n >= MIN_COIN)
                    .ok_or(Error::Funds)?;
                tx.output.push(TxOut {
                    value: Amount::from_sat(net),
                    script_pubkey: script,
                });
                (fee, 0, 0)
            }
        };
        let first = tx.output.len();
        for index in 0..u64::from(count) {
            let divisor = u64::from(count);
            let value = remainder / divisor + u64::from(index < remainder % divisor);
            tx.output.push(TxOut {
                value: Amount::from_sat(value),
                script_pubkey: self.change_script(),
            });
        }
        let txid = tx.compute_txid();
        let change = tx
            .output
            .iter()
            .enumerate()
            .skip(first)
            .map(|(vout, output)| Coin {
                outpoint: OutPoint::new(txid, vout as u32),
                value: output.value.to_sat(),
                confirmed: false,
                change: true,
            })
            .collect();
        Ok((Signed { tx, fee, change }, coins))
    }
}

fn split_value(inputs: usize, value: u64, count: u8, fees: Fees) -> Result<(u64, u64)> {
    let fee = fees
        .bounds(inputs, repeat_n(TAPROOT_LEN, usize::from(count)))?
        .0;
    let remainder = value.checked_sub(fee).ok_or(Error::Funds)?;
    if remainder / u64::from(count) < MIN_COIN {
        return Err(Error::Funds);
    }
    Ok((fee, remainder))
}

// Rounding can put the larger output just above the no-change fee cap.
fn usable_parts(total: u64, count: u8, payout: u64, fees: Fees) -> bool {
    let n = u64::from(count);
    Wallet::usable_reserve(total / n, payout, fees)
        && (total.is_multiple_of(n) || Wallet::usable_reserve(total.div_ceil(n), payout, fees))
}

/// Keep each reserve large enough for a subsequent payment. Drop optional outputs before
/// declining the payout. Only a sub-floor remainder may go to fees, within both limits.
fn payout_change(
    inputs: usize,
    available: u64,
    amount: u64,
    script_len: usize,
    reserves: u8,
    fees: Fees,
) -> Result<(u64, u8, u64)> {
    if amount < MIN_COIN || reserves > MAX_RESERVES || !matches!(script_len, 22 | TAPROOT_LEN) {
        return Err(Error::Policy);
    }
    for count in (2..=reserves).rev() {
        let lengths = std::iter::once(script_len).chain(repeat_n(TAPROOT_LEN, usize::from(count)));
        let Ok((fee, _)) = fees.bounds(inputs, lengths) else {
            continue;
        };
        let Some(change) = available.checked_sub(fee) else {
            continue;
        };
        if usable_parts(change, count, amount, fees) {
            return Ok((fee, count, change));
        }
    }
    single_change(inputs, available, script_len, fees)
}

fn single_change(
    inputs: usize,
    available: u64,
    script_len: usize,
    fees: Fees,
) -> Result<(u64, u8, u64)> {
    if let Ok((fee, _)) = fees.bounds(inputs, [script_len, TAPROOT_LEN])
        && let Some(change) = available.checked_sub(fee)
        && change >= MIN_COIN
    {
        return Ok((fee, 1, change));
    }
    let (minimum, maximum) = fees.bounds(inputs, [script_len])?;
    if available < minimum {
        return Err(Error::Funds);
    }
    if available > maximum || available - minimum >= MIN_COIN {
        return Err(Error::Fee);
    }
    Ok((available, 0, 0))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::indexing_slicing)]
mod tests {
    use super::*;
    use bitcoin::{Txid, WPubkeyHash, WScriptHash, secp256k1::schnorr};
    use std::{env, fs, process};

    const FEES: Fees = Fees {
        rate: 2,
        max_rate: 3,
        max_fee: 10_000,
    };

    fn coin(value: u64) -> Coin {
        Coin {
            outpoint: OutPoint::new(Txid::from_byte_array([3; 32]), 1),
            value,
            change: false,
            confirmed: true,
        }
    }

    fn pay() -> Target {
        Target::Pay {
            script: ScriptBuf::new_p2wpkh(&WPubkeyHash::from_byte_array([7; 20])),
            amount: 1_000_000,
            reserves: 8,
        }
    }

    #[test]
    fn rounding_cannot_put_even_one_reserve_above_the_next_fee_cap() {
        let fees = Fees {
            rate: 1,
            max_rate: 10,
            max_fee: 10_000,
        };
        let payout = 1_000_000;
        assert!(usable_parts(2_001_980, 2, payout, fees));
        assert!(!usable_parts(2_001_981, 2, payout, fees));
        assert_eq!(
            Wallet::split_count(2_001_981 + 154, payout, 8, fees),
            Ok(None)
        );
    }

    #[test]
    fn exclusive_creation_and_damaged_or_missing_key_fail_closed() {
        let path = env::temp_dir().join(format!("faucet-key-{}", process::id()));
        assert!(Wallet::open(&path, false, false).is_err());
        let wallet = Wallet::open(&path, true, false).unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(Wallet::open(&path, true, false).is_err());
        assert_eq!(
            wallet.address(),
            Wallet::open(&path, false, false).unwrap().address()
        );
        assert!(Wallet::open(&path, false, true).is_err());
        let mut bytes = fs::read(&path).unwrap();
        bytes[0] ^= 1;
        fs::write(&path, bytes).unwrap();
        assert!(matches!(
            Wallet::open(&path, false, false),
            Err(Error::Identity)
        ));
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn only_other_native_witness_addresses_on_the_expected_network() {
        let wallet = Wallet::test_wallet().unwrap();
        let other = Wallet::derive(&[55; 32], false).unwrap();
        for script in [
            ScriptBuf::new_p2wpkh(&WPubkeyHash::from_byte_array([9; 20])),
            ScriptBuf::new_p2wsh(&WScriptHash::from_byte_array([4; 32])),
            other.script(),
        ] {
            let address = |network| Address::from_script(&script, network).unwrap().to_string();
            assert_eq!(
                wallet.destination(&address(Network::Testnet4)).unwrap(),
                script
            );
            for network in [Network::Bitcoin, Network::Regtest] {
                assert_eq!(
                    wallet.destination(&address(network)),
                    Err(Error::Destination)
                );
            }
        }
        let change = Address::from_script(&wallet.change_script(), Network::Testnet4)
            .unwrap()
            .to_string();
        for address in [
            wallet.address(),
            change,
            String::from("tb1q"),
            "1".repeat(1024),
        ] {
            assert_eq!(wallet.destination(&address), Err(Error::Destination));
        }
    }

    fn check_signatures(wallet: &Wallet, tx: &Transaction, coins: &[Coin]) {
        let secp = Secp256k1::verification_only();
        let prevouts: Vec<_> = tx
            .input
            .iter()
            .map(|input| {
                let coin = coins
                    .iter()
                    .find(|coin| coin.outpoint == input.previous_output)
                    .unwrap();
                TxOut {
                    script_pubkey: if coin.change {
                        wallet.change_script()
                    } else {
                        wallet.script()
                    },
                    value: Amount::from_sat(coin.value),
                }
            })
            .collect();
        let mut cache = SighashCache::new(tx);
        for (i, input) in tx.input.iter().enumerate() {
            let sig = schnorr::Signature::from_slice(&input.witness[0]).unwrap();
            let key =
                XOnlyPublicKey::from_slice(&prevouts[i].script_pubkey.as_bytes()[2..]).unwrap();
            let digest = cache
                .taproot_key_spend_signature_hash(
                    i,
                    &Prevouts::All(&prevouts),
                    TapSighashType::Default,
                )
                .unwrap();
            secp.verify_schnorr(&sig, &Message::from(digest), &key)
                .unwrap();
        }
    }

    #[test]
    fn verifies_signatures_and_conserves_satoshis_for_parent_and_change_child() {
        let wallet = Wallet::test_wallet().unwrap();
        let funding = coin(13_000_001);
        let parent = wallet.build(&[funding], pay(), FEES).unwrap();
        check_signatures(&wallet, &parent.tx, &[funding]);
        assert_eq!(parent.tx.version, Version::TWO);
        assert_eq!(parent.tx.output[0].value.to_sat(), 1_000_000);
        assert_eq!(parent.fee, parent.tx.vsize() as u64 * FEES.rate);
        assert_eq!(parent.change.len(), 8);
        assert_eq!(
            parent
                .tx
                .output
                .iter()
                .map(|o| o.value.to_sat())
                .sum::<u64>()
                + parent.fee,
            funding.value
        );
        let change = parent.change[0];
        assert_eq!(change.outpoint, OutPoint::new(parent.tx.compute_txid(), 1));
        assert_eq!(change.value, parent.tx.output[1].value.to_sat());
        let child = wallet.build(&[change], pay(), FEES).unwrap();
        check_signatures(&wallet, &child.tx, &[change]);
        assert_eq!(child.change.len(), 1);
        assert_eq!(child.tx.input[0].previous_output, change.outpoint);
        assert_eq!(child.tx.output[0].value.to_sat(), 1_000_000);
        assert_eq!(child.fee, child.tx.vsize() as u64 * FEES.rate);
    }

    #[test]
    fn sweep_preview_is_unsigned_and_stable_across_candidate_order() {
        let wallet = Wallet::test_wallet().unwrap();
        let destination = Wallet::derive(&[36; 32], false).unwrap().script();
        let input = coin(8_500_000);
        let split = wallet.build(&[input], Target::Split(4), FEES).unwrap();
        assert_eq!(split.change.len(), 4);
        assert_eq!(split.fee, split.tx.vsize() as u64 * FEES.rate);
        assert_eq!(
            wallet.preview_sweep(&split.change[..1], destination.clone(), FEES),
            Err(Error::Funds)
        );
        assert_eq!(
            wallet.build(&split.change[..1], Target::Split(2), FEES),
            Err(Error::Funds)
        );
        assert_eq!(wallet.build(&split.change, pay(), FEES), Err(Error::Funds));
        let reserve = Coin {
            confirmed: true,
            ..split.change[1]
        };
        let other = Coin {
            outpoint: OutPoint::new(input.outpoint.txid, 2),
            ..input
        };
        let preview = wallet
            .preview_sweep(&[reserve, other], destination.clone(), FEES)
            .unwrap();
        assert!(preview.tx.input.iter().all(|i| i.witness.is_empty()));
        let signed = wallet
            .build(&[other, reserve], Target::Sweep(destination), FEES)
            .unwrap();
        check_signatures(&wallet, &signed.tx, &[reserve, other]);
        assert_eq!(preview.fee, signed.fee);
        assert_eq!(signed.fee, signed.tx.vsize() as u64 * FEES.rate);
        assert_eq!(preview.tx.compute_txid(), signed.tx.compute_txid());
        assert_eq!(
            signed.tx.output[0].value.to_sat() + signed.fee,
            reserve.value + other.value
        );
        assert!(signed.change.is_empty());
    }

    #[test]
    fn rejects_duplicates_unconfirmed_returns_dust_and_fee_overruns() {
        let wallet = Wallet::test_wallet().unwrap();
        let input = coin(10_000_000);
        for coins in [
            vec![input, input],
            vec![Coin {
                confirmed: false,
                ..input
            }],
            vec![coin(999)],
            vec![coin(u64::MAX)],
        ] {
            assert_eq!(wallet.build(&coins, pay(), FEES), Err(Error::Funds));
        }
        for fees in [
            Fees { rate: 4, ..FEES },
            Fees {
                max_fee: 10,
                ..FEES
            },
            Fees {
                rate: u64::MAX,
                ..FEES
            },
        ] {
            assert_eq!(wallet.build(&[input], pay(), fees), Err(Error::Fee));
        }
        let clipped = wallet
            .build(
                &[input],
                pay(),
                Fees {
                    max_fee: 300,
                    ..FEES
                },
            )
            .unwrap();
        assert_eq!(clipped.change.len(), 1);
        assert!(clipped.fee <= 300);
        assert_eq!(
            wallet.build(&[coin(1_000_700)], pay(), FEES),
            Err(Error::Fee)
        );
    }
}
