import React, {useEffect, useState} from 'react';
import {
  Image,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {PinInput} from '../components/PinInput';
import {PrimaryButton} from '../components/PrimaryButton';
import {useSecureMic} from '../hooks/useSecureMic';
import {senderController, type SenderControllerState} from '../services/senderController';
import type {Credentials, RemotePermissions} from '../types';
import {ALL_PERMISSIONS} from '../types';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const appLogo = require('../assets/app-logo.png');

interface Props {
  credentials: Credentials | null;
  onCredentials: (credentials: Credentials | null) => void;
}

/**
 * Clean UI: only simple human status is shown. Technical notices
 * (signaling/heartbeat/buffering/TURN/SDP jargon) are mapped to plain
 * words or hidden. LIVE / Stop / Revoke always stay visible.
 * Logo + app name swap point: `appLogo` require above and the
 * heroTitle text below — change those two when new branding arrives.
 */
function cleanNotice(text: string | null | undefined): string | null {
  if (!text) return null;
  const t = text.toLowerCase();
  if (
    t.includes('synced') ||
    t.includes('buffered audio') ||
    t.includes('heartbeat')
  ) {
    return null;
  }
  if (t.includes('reconnect') || t.includes('interrupted') || t.includes('buffering')) {
    return 'Reconnecting…';
  }
  if (t.includes('signaling') || t.includes('sdp') || t.includes('turn')) {
    return 'Connection problem. Tap Stop, then try again.';
  }
  return text;
}

/**
 * Quickshare 2.0 Sender — thin view over `senderController`.
 *
 * Connection, signaling, Headless JS keepalive, and watchdog timers
 * live in the singleton `senderController` so closing/swiping the
 * Activity never drops background connectivity.
 */
export function SenderScreen({
  credentials: _credentials,
  onCredentials,
}: Props): React.JSX.Element {
  const snapshot = useSecureMic();
  const [ctrl, setCtrl] = useState<SenderControllerState>(() =>
    senderController.getState(),
  );
  const [pairingKey, setPairingKey] = useState('');
  const [approvalPermissions, setApprovalPermissions] =
    useState<RemotePermissions>({...ALL_PERMISSIONS});

  useEffect(() => {
    senderController.setCredentialsHandler(onCredentials);
    const unsub = senderController.subscribe(setCtrl);
    void senderController.init(true);
    return () => {
      unsub();
    };
  }, [onCredentials]);

  const live = snapshot.connectionState === 'LIVE' || snapshot.status === 'live';
  const pendingPairing = snapshot.pendingPairing;
  const pendingSession = snapshot.pendingSessionRequest;
  const pendingKey = pendingPairing
    ? `pairing:${pendingPairing.pairingId}`
    : pendingSession
      ? `session:${pendingSession.requestId}`
      : null;

  useEffect(() => {
    if (pendingPairing) {
      setApprovalPermissions(
        pendingPairing.requestedPermissions ?? {...ALL_PERMISSIONS},
      );
    } else if (pendingSession) {
      setApprovalPermissions({...pendingSession.requestedPermissions});
    }
  }, [pendingKey, pendingPairing, pendingSession]);

  const requester = pendingPairing
    ? pendingPairing.receiverName
    : (pendingSession?.receiverName ?? 'Receiver');

  const connecting =
    ctrl.busy ||
    snapshot.connectionState === 'RECONNECTING' ||
    snapshot.syncState === 'reconnecting';
  const statusText = snapshot.pausedForCall
    ? '⏸ Paused (Call)'
    : live
      ? '● LIVE'
      : ctrl.serverConnected
        ? 'Connected ✓'
        : connecting
          ? 'Connecting…'
          : 'Ready';
  const notice = cleanNotice(ctrl.notice) ?? cleanNotice(snapshot.notice);
  const error = cleanNotice(ctrl.error) ?? cleanNotice(snapshot.error);

  const connect = async () => {
    try {
      await senderController.connect(pairingKey);
      setPairingKey('');
    } catch {
      // error is published on ctrl.error
    }
  };

  if (ctrl.persistentAuth && ctrl.serverConnected) {
    return (
      <View style={styles.failedContainer}>
        <View style={styles.failedCard}>
          <View style={styles.failedIconCircle}>
            <Text style={styles.failedIconText}>✕</Text>
          </View>
          <Text style={styles.failedText}>FAILED</Text>
        </View>
      </View>
    );
  }

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <View style={styles.hero}>
        <Image
          source={appLogo}
          style={styles.heroLogo}
          accessibilityLabel="Quiwe logo"
        />
        <Text style={styles.heroTitle}>Quiwe</Text>
        <Text style={styles.body}>Sender</Text>
        <View style={styles.statusRow}>
          <Text style={styles.readyPill}>{statusText}</Text>
        </View>
      </View>

      {notice ? <Text style={styles.notice}>{notice}</Text> : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}

      {ctrl.permissions && (!ctrl.permissions.microphone || !ctrl.permissions.camera) ? (
        <View style={styles.card}>
          <Text style={styles.body}>Allow microphone and camera to continue.</Text>
          <PrimaryButton
            title="Allow permissions"
            onPress={() => void senderController.askPermissions()}
          />
        </View>
      ) : (pendingPairing || pendingSession) && !ctrl.persistentAuth ? (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Allow {requester}?</Text>
          <PrimaryButton
            title="Allow"
            busy={ctrl.busy}
            onPress={() => void senderController.decide(true, approvalPermissions)}
          />
          <PrimaryButton
            title="Deny"
            variant="danger"
            busy={ctrl.busy}
            onPress={() => void senderController.decide(false, approvalPermissions)}
          />
        </View>
      ) : (
        <View style={styles.card}>
          <PinInput
            label="Pairing code from Receiver"
            value={pairingKey}
            onChangeText={setPairingKey}
          />
          <PrimaryButton
            title="Connect"
            busy={ctrl.busy}
            disabled={pairingKey.length !== 6}
            onPress={() => void connect()}
          />
        </View>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {flexGrow: 1, justifyContent: 'center', padding: 24},
  hero: {alignItems: 'center', paddingVertical: 22},
  heroLogo: {width: 96, height: 96, borderRadius: 24, marginBottom: 12},
  heroTitle: {fontSize: 34, fontWeight: '800', color: '#f2fff6'},
  heroAccent: {color: '#22c55e'},
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 10,
  },
  readyPill: {
    color: '#22c55e',
    borderWidth: 1,
    borderColor: '#22c55e',
    borderRadius: 999,
    paddingHorizontal: 16,
    paddingVertical: 5,
    overflow: 'hidden',
    fontWeight: '700',
  },
  syncMeta: {
    fontSize: 12,
    color: '#8fa89a',
    marginTop: 8,
  },
  card: {
    backgroundColor: '#0a1a12',
    borderWidth: 1,
    borderColor: '#1d3a2a',
    borderRadius: 16,
    padding: 16,
    marginVertical: 12,
  },
  cardTitle: {
    fontSize: 20,
    fontWeight: '800',
    color: '#f2fff6',
    marginBottom: 10,
    textAlign: 'center',
  },
  batteryBox: {
    borderWidth: 1,
    borderColor: '#ca8a04',
    backgroundColor: '#1c1917',
    borderRadius: 12,
    padding: 12,
    marginBottom: 10,
  },
  batteryText: {
    fontSize: 13,
    lineHeight: 18,
    color: '#fde68a',
    marginBottom: 6,
    textAlign: 'center',
  },
  bufferBox: {
    borderWidth: 1,
    borderColor: '#22c55e',
    backgroundColor: '#0d2016',
    borderRadius: 12,
    padding: 10,
    marginVertical: 6,
  },
  bufferText: {
    color: '#86efac',
    fontSize: 13,
    fontWeight: '600',
    textAlign: 'center',
  },
  body: {
    fontSize: 15,
    lineHeight: 21,
    color: '#c7d8cd',
    marginVertical: 3,
    textAlign: 'center',
  },
  notice: {
    color: '#22c55e',
    marginVertical: 6,
    lineHeight: 20,
    textAlign: 'center',
  },
  error: {
    color: '#ef4444',
    marginVertical: 6,
    lineHeight: 20,
    textAlign: 'center',
  },
  failedContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#f5f5f5',
  },
  failedCard: {
    alignItems: 'center',
    paddingVertical: 30,
    paddingHorizontal: 45,
    backgroundColor: '#ffffff',
    borderRadius: 14,
    elevation: 4,
    shadowColor: '#000000',
    shadowOffset: {width: 0, height: 4},
    shadowOpacity: 0.08,
    shadowRadius: 20,
  },
  failedIconCircle: {
    width: 55,
    height: 55,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 28,
    backgroundColor: '#fee2e2',
    marginBottom: 12,
  },
  failedIconText: {
    color: '#dc2626',
    fontSize: 28,
    lineHeight: 32,
  },
  failedText: {
    color: '#dc2626',
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: 1.5,
  },
});
