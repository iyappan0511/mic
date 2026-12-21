import React, {useEffect, useState} from 'react';
import {
  ActivityIndicator,
  Alert,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {InfoCard} from '../components/InfoCard';
import {PrimaryButton} from '../components/PrimaryButton';
import {APP_ROLE} from '../config';
import {ApiClient} from '../services/api';
import {ensureSenderIdentity} from '../services/registration';
import {loadSettings} from '../services/settings';
import {
  loadPairedReceivers,
  savePairedReceivers,
} from '../services/storage';
import {secureMic} from '../services/webrtc';
import type {Credentials, PairedReceiver} from '../types';

interface Props {
  credentials: Credentials | null;
  onCredentials: (credentials: Credentials | null) => void;
}

/**
 * Sender-side paired-receiver management (development/unlocked route;
 * the locked Sender dashboard has the same list built in). Revoke is
 * immediate. In the Receiver app, device management lives on the
 * dashboard (Super Admin) — receiver devices are never registered.
 */
export function DeviceManagementScreen({
  credentials,
  onCredentials,
}: Props): React.JSX.Element {
  const [receivers, setReceivers] = useState<PairedReceiver[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = async () => {
    setLoading(true);
    setError(null);
    try {
      setReceivers(await loadPairedReceivers());
      const settings = await loadSettings('sender');
      const {credentials: creds, api} = await ensureSenderIdentity(
        credentials,
        settings.deviceName,
        onCredentials,
      );
      onCredentials(creds);
      const fresh = await api.listPairedReceivers();
      setReceivers(fresh);
      await savePairedReceivers(fresh);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Could not load paired receivers.',
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (APP_ROLE !== 'receiver') {
      void refresh();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (APP_ROLE === 'receiver') {
    return (
      <ScrollView contentContainerStyle={styles.container}>
        <Text style={styles.title}>Manage devices</Text>
        <InfoCard
          title="Use the Receiver dashboard"
          body="Sender devices, Sub Receivers, assignments, logs, and revocation are managed from the Quickshare 2.0 Receiver dashboard after sign-in."
        />
      </ScrollView>
    );
  }

  const revoke = (receiver: PairedReceiver) => {
    Alert.alert(
      'Revoke receiver?',
      `"${receiver.name}" will be disconnected immediately and lose access.`,
      [
        {text: 'Cancel', style: 'cancel'},
        {
          text: 'Revoke now',
          style: 'destructive',
          onPress: () => {
            void (async () => {
              try {
                await secureMic.revokeReceiver(receiver.receiverId).catch(
                  async () => {
                    if (credentials) {
                      const api = new ApiClient(undefined, {
                        accessToken: credentials.token,
                        refreshToken: credentials.refreshToken,
                      });
                      await api.revokePairedReceiver(receiver.receiverId);
                    }
                  },
                );
                const next = receivers.filter(
                  r => r.receiverId !== receiver.receiverId,
                );
                setReceivers(next);
                await savePairedReceivers(next);
              } catch (err) {
                setError(err instanceof Error ? err.message : 'Revoke failed.');
              }
            })();
          },
        },
      ],
    );
  };

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text style={styles.title}>Paired receivers</Text>
      {credentials ? (
        <Text style={styles.subtitle}>
          This sender: {credentials.deviceName} · {credentials.deviceId}
        </Text>
      ) : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {loading ? <ActivityIndicator style={styles.spinner} /> : null}
      {receivers.length === 0 && !loading ? (
        <Text style={styles.empty}>
          No paired receivers yet. Use “Add Receiver +” on the Sender
          dashboard.
        </Text>
      ) : (
        receivers.map(receiver => (
          <View key={receiver.receiverId} style={styles.row}>
            <View style={styles.details}>
              <Text style={styles.name}>{receiver.name}</Text>
              <Text style={styles.meta}>
                {receiver.online === undefined
                  ? ''
                  : receiver.online
                    ? 'online · '
                    : 'offline · '}
                {receiver.receiverId}
              </Text>
            </View>
            <PrimaryButton
              title="Revoke"
              variant="danger"
              onPress={() => revoke(receiver)}
            />
          </View>
        ))
      )}
      <PrimaryButton
        title="Refresh"
        variant="secondary"
        busy={loading}
        onPress={() => void refresh()}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {padding: 20},
  title: {fontSize: 26, fontWeight: '800', color: '#f2fff6'},
  subtitle: {fontSize: 14, color: '#c7d8cd', marginVertical: 8},
  empty: {color: '#8fa89a', marginVertical: 12},
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#2a4a38',
  },
  details: {flex: 1, paddingRight: 10},
  name: {fontSize: 16, fontWeight: '700', color: '#f2fff6'},
  meta: {fontSize: 12, color: '#8fa89a', marginTop: 2},
  spinner: {marginVertical: 12},
  error: {color: '#ef4444', marginVertical: 6, lineHeight: 20},
});
