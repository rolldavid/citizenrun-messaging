//! The key that hides the names. It is the server's secret and comes with each job.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use akd::ecvrf::{VRFKeyStorage, VrfError};
use akd_core::configuration::Configuration;
use akd_core::ecvrf::{VRFExpandedPrivateKey, VRFPublicKey};
use akd_core::{AkdLabel, AkdValue, NodeLabel, VersionFreshness};
use async_trait::async_trait;

use crate::store::Rows;

/// Names hidden between two pauses.
const AT_ONCE: usize = 16;

type Which = (AkdLabel, VersionFreshness, u64);

#[derive(Clone)]
pub struct Key {
    secret: [u8; 32],
    rows: Rows,
    known: Arc<Mutex<HashMap<Which, NodeLabel>>>,
}

impl Key {
    pub fn new(secret: [u8; 32], rows: Rows) -> Self {
        Self {
            secret,
            rows,
            known: Arc::default(),
        }
    }

    /// The places of these entries in the tree, with all rows around them read.
    pub async fn places<TC: Configuration>(
        &self,
        wanted: Vec<Which>,
    ) -> Result<Vec<NodeLabel>, VrfError> {
        let key = self.get_vrf_private_key().await?;
        let expanded = VRFExpandedPrivateKey::from(&key);
        let public = VRFPublicKey::from(&key);
        let mut places = Vec::with_capacity(wanted.len());
        for some in wanted.chunks(AT_ONCE) {
            for which in some {
                let held = self.known.lock().expect("one thread").get(which).copied();
                let place = held.unwrap_or_else(|| {
                    let (name, fresh, version) = which;
                    Self::get_node_label_with_expanded_key::<TC>(
                        &expanded, &public, name, *fresh, *version,
                    )
                });
                self.known
                    .lock()
                    .expect("one thread")
                    .insert(which.clone(), place);
                places.push(place);
            }
            if some.len() == AT_ONCE {
                self.rows.pause().await;
            }
        }
        self.rows
            .read_ahead(&places)
            .await
            .map_err(|_| VrfError::SigningKey(String::new()))?;
        Ok(places)
    }
}

#[async_trait]
impl VRFKeyStorage for Key {
    async fn retrieve(&self) -> Result<Vec<u8>, VrfError> {
        Ok(self.secret.to_vec())
    }

    async fn get_node_label<TC: Configuration>(
        &self,
        name: &AkdLabel,
        fresh: VersionFreshness,
        version: u64,
    ) -> Result<NodeLabel, VrfError> {
        let which = (name.clone(), fresh, version);
        if let Some(place) = self.known.lock().expect("one thread").get(&which) {
            return Ok(*place);
        }
        Ok(self.places::<TC>(vec![which]).await?[0])
    }

    async fn get_node_labels<TC: Configuration>(
        &self,
        wanted: &[(AkdLabel, VersionFreshness, u64, AkdValue)],
    ) -> Result<Vec<((AkdLabel, VersionFreshness, u64, AkdValue), NodeLabel)>, VrfError> {
        let which = wanted
            .iter()
            .map(|(name, fresh, version, _)| (name.clone(), *fresh, *version));
        let places = self.places::<TC>(which.collect()).await?;
        Ok(wanted.iter().cloned().zip(places).collect())
    }
}
