import React, {useEffect, useRef, useState} from 'react';
import {
  ActivityIndicator,
  Alert,
  NativeModules,
  PermissionsAndroid,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
/* RTCView lazy-loaded in Live View only (native crash guard). */
let _RTCView:any=null;
const RTCView=(props:any)=>{const V=getRTCView();return V?React.createElement(V,props):React.createElement(Text,null,'Video unavailable (native module error)');}; function getRTCView():any{try{if(!_RTCView)_RTCView=require('react-native-webrtc').RTCView;}catch{_RTCView=null;}return _RTCView;}
import {InfoCard} from '../components/InfoCard';
import {PermissionToggles} from '../components/PermissionToggles';
import {PrimaryButton} from '../components/PrimaryButton';
import {StatusPill} from '../components/StatusPill';
import {ToggleRow} from '../components/ToggleRow';
import {VIDEO_QUALITY_PRESETS} from '../config';
import {useAuthSession} from '../hooks/useAuthSession';
import {useSecureMic} from '../hooks/useSecureMic';
import {ApiClient} from '../services/api';
import {loadSettings} from '../services/settings';
import {SignalingClient} from '../services/signaling';
import {
  clearAuthSession,
  loadReceiverDeviceId,
  saveAuthSession,
  saveLastRole,
  saveReceiverDeviceId,
} from '../services/storage';
import {secureMic} from '../services/webrtc';
import {logAction} from '../services/diag';
import type {
  AuthSession,
  Credentials,
  RemotePermissions,
  SenderDevice,
  SubReceiver,
  VideoQuality,
} from '../types';
import {intersectPermissions} from '../types';
import {LogsPanel, ReceiverManagementPanel} from './AdminPanels';
import {SettingsScreen} from './SettingsScreen';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const appLogo = require('../assets/app-logo.png');

interface Props {
  credentials: Credentials | null;
  onCredentials: (credentials: Credentials | null) => void;
  initialCode?: string;
}

type AdminPanel = 'receivers' | 'logs' | null;

/** Pure-JS UUID-shaped id. Deliberately no quick-crypto/keychain
 *  import in the Receiver bundle path — native crypto calls crashed
 *  this screen; the id is only a signaling presence label. */
function generateDeviceId(): string {
  const hex = Array.from({length: 32}, () =>
    Math.floor(Math.random() * 16).toString(16)).join('');
  const variant = ((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80)
    .toString(16).padStart(2, '0');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-4${hex.slice(13,16)}-${variant}${hex.slice(18,20)}-${hex.slice(20,32)}`;
}

function permissionSummary(p: RemotePermissions): string {
  const parts = [
    p.audio ? 'audio' : null,
    p.video ? 'video' : null,
    p.cameraSwitch ? 'camera switch' : null,
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'none';
}

/**
 * Quickshare 2.0 Receiver.
 *
 * ID + password login only — no third-party sign-in, no public
 * registration. The Super Admin account is seeded on the server
 * (SUPER_ADMIN_ID / SUPER_ADMIN_PASSWORD); Sub Receiver accounts are
 * created by the Super Admin. Same login form for both; the server
 * account decides the role. Super Admin sees ALL senders and manages
 * Sub Receivers/logs; Sub Receivers see only assigned senders.
 * Reinstalling and logging in with the same ID restores backend
 * records — no re-pairing.
 *
 * Live access is per-request: Request -> sender Allow/Deny with
 * separate audio/video/camera-switch toggles -> only then do the
 * permission-gated Audio/Video/camera controls work.
 *
 * Quickshare22 home: Connected Devices list ("Device 1", "Device 2",
 * Quickshare18 home (restored): logo, + New Device, Connected
 * Devices; tap device -> Live View below (Play Video / Play
 * Audio / Stop / Record / Delete). Add-device code panel.
 */
export function ReceiverScreen(_props: Props): React.JSX.Element {
  const snapshot = useSecureMic();
  const {session, loading: sessionLoading, setSession} = useAuthSession();
  const [receiverIdInput, setReceiverIdInput] = useState('');
  const [passwordInput, setPasswordInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [adminPanel, setAdminPanel] = useState<AdminPanel>(null);
  const [senders, setSenders] = useState<SenderDevice[]>([]);
  const [subs, setSubs] = useState<SubReceiver[]>([]);
  const [selected, setSelected] = useState<SenderDevice | null>(null);
  const [requested, setRequested] = useState<RemotePermissions>({
    audio: true,
    video: false,
    cameraSwitch: false,
  });
  const [showAddDevice, setShowAddDevice] = useState(false);
  const [addCode, setAddCode] = useState<string | null>(null);
  const [codeSecondsLeft, setCodeSecondsLeft] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recordMsg, setRecordMsg] = useState<string|null>(null);
  const [dataSaver, setDataSaverState] = useState(true);
  const recordBusyRef = useRef(false);
  const toggleRecord = async () => {
    // Guarded: double-tap / missing native module / native rejection
    // must show an on-screen error, never exit the app.
    if (recordBusyRef.current) return;
    recordBusyRef.current = true;
    try {
      const mod = (NativeModules as any)?.QuickshareRecord;
      if (!mod || typeof mod.startRecording !== 'function' ||
          typeof mod.stopRecording !== 'function') {
        setRecordMsg('Recording not available in this build.'); return;
      }
      if (!recording) {
        await PermissionsAndroid.request(
          PermissionsAndroid.PERMISSIONS.RECORD_AUDIO).catch(() => null);
        const started = mod.startRecording();
        if (!started || typeof started.then !== 'function') {
          setRecordMsg('Record error: recorder did not start.'); return;
        }
        await started;
        setRecording(true);
        setRecordMsg('● Recording… saved on this phone only.');
      } else {
        const path = await mod.stopRecording();
        setRecording(false);
        setRecordMsg('Saved: ' + path);
      }
    } catch (e: any) {
      setRecording(false);
      setRecordMsg('Record error: ' + (e?.message ?? String(e)));
    } finally {
      recordBusyRef.current = false;
    }
  };
  const [playMode, setPlayMode] = useState<'video'|'audio'|null>(null);
  const [cameraFacing, setCameraFacing] =
    useState<'front' | 'rear' | 'both' | null>(null);
  const [quality, setQuality] = useState<VideoQuality>('480p15');
  const [showSettings, setShowSettings] = useState(false);
  const [pendingRequestId, setPendingRequestId] = useState<string | null>(null);
  const [dashboardSync, setDashboardSync] = useState<{
    state: 'synced' | 'reconnecting' | 'offline';
    lastSyncAt: number | null;
    attempt: number;
  }>({state: 'offline', lastSyncAt: null, attempt: 0});
  const [nowMs, setNowMs] = useState(() => Date.now());
  const apiRef = useRef<ApiClient | null>(null);
  const signalingRef = useRef<SignalingClient | null>(null);
  const sessionRef = useRef<AuthSession | null>(null);
  sessionRef.current = session;

  const isAdmin = session?.accountRole === 'super_admin';
  const granted = snapshot.grantedPermissions;
  const awaiting = snapshot.sessionRequestState === 'awaiting_approval';
  const approved = snapshot.sessionRequestState === 'approved';
  useEffect(() => {
    if (!approved || !playMode) return;
    void secureMic.setReceiverAudioOn(true);
    void secureMic.setReceiverVideoOn(playMode === 'video');
  }, [approved, playMode]);

  const displayName = (sender: SenderDevice, _index?: number): string =>
    sender.name || 'Sender device';

  const makeApi = (auth: AuthSession): ApiClient => {
    const api = new ApiClient(undefined, {
      accessToken: auth.accessToken,
      refreshToken: auth.refreshToken,
      accessTokenExpiresAt: auth.accessTokenExpiresAt,
      onTokensRotated: async tokens => {
        // Refresh rotation: persist the new pair, and make future
        // socket reconnects use the new access token.
        const current = sessionRef.current;
        if (!current) {
          return;
        }
        const updated: AuthSession = {
          ...current,
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken ?? current.refreshToken,
          accessTokenExpiresAt: tokens.accessTokenExpiresAt,
        };
        sessionRef.current = updated;
        setSession(updated);
        await saveAuthSession(updated).catch(() => undefined);
        const me = await api.receiverMe().catch(() => null);
        if (me?.deviceToken) {
          presenceRef.current?.updateToken(me.deviceToken);
          signalingRef.current?.updateToken(me.deviceToken);
        } else {
          signalingRef.current?.updateToken(tokens.accessToken);
        }
      },
      onAuthExpired: () => {
        autoTried.current = false;
        void signOutLocal();
      },
    });
    apiRef.current = api;
    return api;
  };

  const loadDashboard = async (auth: AuthSession) => {
    const api = apiRef.current ?? makeApi(auth);
    const senderList = await api.listSenders(auth.accountRole);
    setSenders(senderList);
    // Restoration: backend account may already have a receiver device.
    const me = await api.receiverMe().catch(() => null);
    if (me?.receiverDeviceId &&
        (me.receiverDeviceId !== auth.receiverDeviceId ||
         (me.deviceToken && me.deviceToken !== auth.deviceToken))) {
      const updated = {
        ...auth,
        receiverDeviceId: me.receiverDeviceId,
        deviceId: me.receiverDeviceId,
        deviceToken: me.deviceToken ?? auth.deviceToken,
      };
      sessionRef.current = updated;
      setSession(updated);
      await saveAuthSession(updated).catch(() => undefined);
    }
    if (auth.accountRole === 'super_admin') {
      const [subList, assignments] = await Promise.all([
        api.listSubReceivers().catch(() => []),
        api.listAssignments().catch(() => []),
      ]);
      setSubs(
        subList.map(sub => ({
          ...sub,
          assignments: assignments.filter(
            a => a.receiverAccountId === sub.id,
          ),
        })),
      );
    } else {
      setSubs([]);
    }
    return senderList;
  };

  /* Signed-in (or restored) session: fetch backend records. This is
   * the reinstall-restoration path — same Super Admin sign-in, all
   * senders/sub-receivers return from the server, no re-pairing. */
  useEffect(() => {
    if (!session) {
      return;
    }
    makeApi(session);
    void saveLastRole('receiver').catch(() => undefined);
    void loadDashboard(session).catch(err =>
      setError(err instanceof Error ? err.message : 'Could not load dashboard.'),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.userId, session?.accountRole]);

  /* Awaiting sender approval: poll the request as a fallback when
   * the socket decision was missed / no device token is stored. */
  useEffect(() => {
    if (!awaiting || !pendingRequestId || !apiRef.current) {
      return;
    }
    const timer = setInterval(() => {
      void (async () => {
        try {
          const history = await apiRef.current?.listHistory(
            sessionRef.current?.accountRole ?? 'sub_receiver',
          );
          const entry = history?.find(h => h.id === pendingRequestId);
          if (!entry) {
            return;
          }
          if (entry.action.includes('approved')) {
            secureMic.setSessionRequestState('approved');
          } else if (
            entry.action.includes('denied') ||
            entry.action.includes('expired')
          ) {
            secureMic.setSessionRequestState('denied');
          }
        } catch {
          // Socket path may still deliver the decision.
        }
      })();
    }, 4000);
    return () => clearInterval(timer);
  }, [awaiting, pendingRequestId]);

  const deviceIdForSignIn = async (): Promise<string> => {
    const existing = await loadReceiverDeviceId();
    if (existing) {
      return existing;
    }
    const created = generateDeviceId();
    await saveReceiverDeviceId(created);
    return created;
  };

  const completeSignIn = async (auth: AuthSession) => {
    await saveAuthSession(auth);
    sessionRef.current = auth;
    setSession(auth);
    makeApi(auth);
    await loadDashboard(auth);
  };

  const signIn = async () => {
    setBusy(true);
    setError(null);
    try {
      const api = new ApiClient();
      const auth = await api.loginReceiver({
        receiverId: 'admin',
        password: 'admin',
        deviceId: await deviceIdForSignIn(),
      });
      setPasswordInput('');
      apiRef.current = api;
      await completeSignIn(auth);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Connecting to server…',
      );
    } finally {
      setBusy(false);
    }
  };

  const autoTried = useRef(false);
  useEffect(() => {
    if (sessionLoading || session || autoTried.current) return;
    autoTried.current = true;
    void signIn().then(() => { autoTried.current = false; });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionLoading, session]);

  const signOutLocal = async () => {
    await secureMic.disconnect();
    signalingRef.current = null;
    apiRef.current = null;
    sessionRef.current = null;
    await clearAuthSession();
    setSession(null);
    setSenders([]);
    setSubs([]);
    setSelected(null);
    setPlayMode(null);
    setFullscreen(false);
    setPendingRequestId(null);
    setAdminPanel(null);
    setShowAddDevice(false);
    setAddCode(null);
  };

  const signOut = async () => {
    setBusy(true);
    try {
      await apiRef.current?.logout().catch(() => undefined);
      await signOutLocal();
    } finally {
      setBusy(false);
    }
  };

  const refresh = async () => {
    if (!session) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await loadDashboard(session);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Refresh failed.');
    } finally {
      setBusy(false);
    }
  };

  /**
   * + Add device: this receiver account creates the 6-digit pairing
   * code (POST /api/receiver/pairing-code, ~2 min, single-use). The
   * sender types it and taps Connect — that explicit entry is the
   * sender's consent to pair. Mic/camera still need a per-request
   * Allow on the sender phone afterwards.
   */
  const generateAddCode = async () => {
    const auth = sessionRef.current ?? session;
    if (!auth) {
      setError('Sign in again to add a device.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // PURE JS PATH ONLY. No device-identity / quick-crypto /
      // keychain native call here: the synchronous native keypair
      // generation in ensureDeviceIdentity() crashed the app on
      // + tap (native abort, not catchable from JS). The server
      // does not need a publicKey to mint a pairing code (verified
      // against the live API). Fresh ApiClient from the stored
      // session tokens avoids any stale-token mismatch.
      const api = makeApi(auth);
      const result = await api.createReceiverPairingCode({
        deviceName: auth.displayName ?? 'Receiver',
        platform: 'android',
      });
      const ttl = result.expiresAt
        ? Math.max(0, Math.round((Date.parse(result.expiresAt) - Date.now()) / 1000))
        : (result.expiresInSeconds ?? 120);
      // Display the code FIRST, before any persistence.
      setAddCode(result.code);
      setCodeSecondsLeft(ttl || 120);
      if (result.receiverDeviceId || result.deviceToken) {
        const updated: AuthSession = {
          ...auth,
          receiverDeviceId: result.receiverDeviceId ?? auth.receiverDeviceId,
          deviceId: result.receiverDeviceId ?? auth.deviceId,
          deviceToken: result.deviceToken ?? auth.deviceToken,
        };
        sessionRef.current = updated;
        setSession(updated);
        void saveAuthSession(updated).catch(() => undefined);
      }
      setNotice(
        'Give this 6-digit code to the sender. They type it in ' +
          'Quickshare 2.0 and tap Connect.',
      );
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Could not create a pairing code. Try again.',
      );
    } finally {
      setBusy(false);
    }
  };

  const openAddDevice = () => {
    setShowAddDevice(true);
    void generateAddCode();
  };

  /* Add-device code countdown; at zero the code is dead. */
  useEffect(() => {
    if (!addCode || codeSecondsLeft <= 0) {
      return;
    }
    const timer = setInterval(
      () => setCodeSecondsLeft(seconds => Math.max(0, seconds - 1)),
      1000,
    );
    return () => clearInterval(timer);
  }, [addCode, codeSecondsLeft > 0]);

  /* Always poll the device list while signed in (every 4s, add panel
   * open or not) so a sender that just Connected appears on its own;
   * also refresh immediately after a code is generated. Light list
   * call only — full dashboard load stays on sign-in/manual refresh. */
  useEffect(() => {
    if (!session) {
      return;
    }
    const tick = () => {
      const auth = sessionRef.current;
      if (!auth) return;
      const api = apiRef.current ?? makeApi(auth);
      void api.listSenders(auth.accountRole)
        .then(list => {
          setSenders(list);
          // Keep the open device's online/LIVE flags fresh on its
          // Live View without touching signaling state.
          setSelected(prev =>
            prev
              ? list.find(d => d.deviceId === prev.deviceId) ?? prev
              : prev,
          );
        })
        .catch(() => undefined);
    };
    tick();
    const timer = setInterval(tick, 2000); // Q24 fallback poll 2s; presence push is instant
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.userId, session?.accountRole, showAddDevice]);

  /* Quickshare24 instant presence: keep a signaling socket connected
   * on the dashboard (not only on Play) so sender online/offline is
   * PUSHED by the backend the moment it happens — no scan/poll wait.
   * Separate client from the Play socket; both auto-reconnect 1s->8s. */
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []);

  const presenceRef = useRef<SignalingClient | null>(null);
  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    const applyPresence = (deviceId: string, online: boolean) => {
      setSenders(prev => prev.map(d =>
        d.deviceId === deviceId ? {...d, online, syncState: online ? (d.syncState ?? 'synced') : 'offline'} : d));
      setSelected(prev =>
        prev && prev.deviceId === deviceId ? {...prev, online, syncState: online ? (prev.syncState ?? 'synced') : 'offline'} : prev);
      const auth = sessionRef.current;
      if (online && auth) {
        const api = apiRef.current ?? makeApi(auth);
        void api.listSenders(auth.accountRole)
          .then(setSenders).catch(() => undefined);
      }
    };
    const applyTelemetry = (p: {
      deviceId: string;
      online?: boolean;
      batteryLevel?: number | null;
      isCharging?: boolean | null;
      syncState?: string | null;
      lastSyncAt?: number | string | null;
      bufferedChunks?: number;
    }) => {
      const syncIso =
        typeof p.lastSyncAt === 'number'
          ? new Date(p.lastSyncAt).toISOString()
          : (p.lastSyncAt ?? undefined);
      const patch = (d: SenderDevice): SenderDevice => ({
        ...d,
        online: p.online ?? d.online,
        batteryLevel: typeof p.batteryLevel === 'number' ? p.batteryLevel : d.batteryLevel,
        isCharging: p.isCharging !== undefined ? p.isCharging : d.isCharging,
        syncState: p.syncState !== undefined ? p.syncState : d.syncState,
        lastSyncAt: syncIso ?? d.lastSyncAt,
        bufferedChunks: p.bufferedChunks !== undefined ? p.bufferedChunks : d.bufferedChunks,
      });
      setSenders(prev => prev.map(d => (d.deviceId === p.deviceId ? patch(d) : d)));
      setSelected(prev => (prev && prev.deviceId === p.deviceId ? patch(prev) : prev));
    };
    void (async () => {
      const api = apiRef.current ?? makeApi(session);
      const me = await api.receiverMe().catch(() => null);
      if (cancelled) return;
      const token = me?.deviceToken ?? session.deviceToken ?? session.accessToken;
      const deviceId = me?.receiverDeviceId ?? session.receiverDeviceId ?? session.deviceId;
      if (!token || !deviceId) return;
      const client = new SignalingClient();
      presenceRef.current = client;
      client.setHandlers({
        onDeviceOnline: p => applyPresence(p.deviceId, true),
        onDeviceOffline: p => applyPresence(p.deviceId, false),
        onDeviceTelemetry: p => applyTelemetry(p),
        onSyncAck: p =>
          setDashboardSync({
            state: 'synced',
            lastSyncAt: p.lastSyncAt ?? p.serverTime ?? Date.now(),
            attempt: 0,
          }),
        onReconnecting: attempt =>
          setDashboardSync(prev => ({...prev, state: 'reconnecting', attempt})),
        onDisconnect: () =>
          setDashboardSync(prev => ({...prev, state: 'offline'})),
        onConnect: () => {
          setDashboardSync({state: 'synced', lastSyncAt: Date.now(), attempt: 0});
          const auth = sessionRef.current;
          if (auth) void (apiRef.current ?? makeApi(auth))
            .listSenders(auth.accountRole).then(setSenders)
            .catch(() => undefined);
        },
      });
      await client.connect({token, deviceId, role: 'receiver',
        accountRole: session.accountRole, autoReconnect: true})
        .catch(() => undefined); // backoff loop keeps retrying
    })();
    return () => {
      cancelled = true;
      presenceRef.current?.disconnect();
      presenceRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.userId, session?.accountRole]);

  const deleteSender = (sender: SenderDevice) => {
    Alert.alert(
      'Delete device?',
      `"${displayName(sender)}" will be removed completely. It can connect again only with a new key.`,
      [
        {text: 'Cancel', style: 'cancel'},
        {
          text: 'Delete',
          style: 'destructive',
          onPress: () => {
            void (async () => {
              try {
                const api = apiRef.current ?? (session ? makeApi(session) : null);
                await api?.deleteSenderDevice(sender.deviceId);
                setSenders(prev => prev.filter(d => d.deviceId !== sender.deviceId));
                if (selected?.deviceId === sender.deviceId) {
                  setSelected(null);
                                setPlayMode(null);
                  setFullscreen(false);
                  await secureMic.disconnect('Device deleted.').catch(() => undefined);
                }
                setNotice('Device deleted.');
                if (session) {
                  await loadDashboard(session).catch(() => undefined);
                }
              } catch (err) {
                setError(err instanceof Error ? err.message : 'Delete failed.');
              }
            })();
          },
        },
      ],
    );
  };

  const copyCode = () => {
    if (!addCode) return;
    try {
      const clip = NativeModules.Clipboard as
        | {setString?: (value: string) => void}
        | undefined;
      if (clip?.setString) {
        clip.setString(addCode);
        setNotice(`Key copied: ${addCode}`);
      } else {
        setNotice(`Key: ${addCode}`);
      }
    } catch {
      setNotice(`Key: ${addCode}`);
    }
  };

  /**
   * POST /api/sessions/request, then wait for the sender's Allow/Deny.
   * Signaling attaches first so the decision (and later the offer)
   * cannot be missed. Nothing plays until approval + Audio/Video ON.
   */
  const requestAccess = async (
    senderOverride?: SenderDevice,
    requestedOverride?: RemotePermissions,
  ) => {
    const api = apiRef.current;
    const target = senderOverride ?? selected;
    if (!api || !session || !target) {
      return;
    }
    const effective = intersectPermissions(
      requestedOverride ?? requested,
      target.permissions,
    );
    if (!effective.audio && !effective.video) {
      setError('Request audio or video (within your allowed permissions).');
      return;
    }
    setBusy(true);
    setError(null);
    logAction('requestAccess start');
    try {
      const settings = await loadSettings('receiver');
      // Fresh receiver DEVICE token for signaling auth (account token
      // alone fails socket auth — that silently killed Play).
      const me = await api.receiverMe().catch(() => null);
      const authNow: AuthSession = me?.deviceToken
        ? {...session, receiverDeviceId: me.receiverDeviceId ?? session.receiverDeviceId,
           deviceId: me.receiverDeviceId ?? session.deviceId, deviceToken: me.deviceToken}
        : session;
      if (me?.deviceToken) {
        sessionRef.current = authNow;
        setSession(authNow);
        void saveAuthSession(authNow).catch(() => undefined);
      }
      // No disconnect() here: native teardown on the toggle path
      // crashed the app. attachReceiver resets transport in JS.
      const signaling = new SignalingClient();
      signalingRef.current = signaling;
      // Signaling authenticates the receiver DEVICE token (from
      // pairing), not the account token. Without one (e.g. after
      // reinstall) the request still goes over REST and the
      // decision is polled — see the awaiting effect below.
      const signalingToken = authNow.deviceToken ?? authNow.accessToken;
      const signalingDeviceId = authNow.receiverDeviceId ?? authNow.deviceId;
      await signaling.connect({
          token: signalingToken,
          deviceId: signalingDeviceId,
          role: 'receiver',
          accountRole: authNow.accountRole,
          autoReconnect: settings.autoReconnect,
        });
      logAction('signaling connected, attachReceiver');
      secureMic.attachReceiver({
        signaling,
        api,
        credentials: {
          deviceId: authNow.receiverDeviceId ?? authNow.deviceId,
          token: authNow.deviceToken ?? authNow.accessToken,
          refreshToken: authNow.refreshToken,
          deviceName: authNow.displayName ?? 'Receiver',
          role: 'receiver',
        },
        settings,
        pairingId: '',
        senderDeviceId: target.deviceId,
        senderName: target.name,
        permissions: target.permissions,
      });
      secureMic.setSessionRequestState('awaiting_approval');
      secureMic.setPlayIntent(effective.video ? 'video' : 'audio');
      const result = await api.requestSession({
        senderDeviceId: target.deviceId,
        permissions: effective,
      });
      setPendingRequestId(result.requestId || null);
      if (result.status === 'approved') {
        secureMic.setSessionRequestState('approved');
      } else if (result.status === 'denied') {
        secureMic.setSessionRequestState('denied');
      }
      setNotice(
        'Connecting… sender already allowed once, stream starts automatically.',
      );
    } catch (err) {
      secureMic.setSessionRequestState('none');
      setError(err instanceof Error ? err.message : 'Request failed.');
    } finally {
      setBusy(false);
    }
  };

  const cancelRequest = async () => {
    try {
      if (pendingRequestId) {
        await apiRef.current?.cancelSessionRequest(pendingRequestId);
      }
    } catch {
      // Sender may have already decided; local state still clears.
    }
    setPendingRequestId(null);
    secureMic.setSessionRequestState('none');
    await secureMic.disconnect();
    setPlayMode(null);
    setFullscreen(false);
    setNotice('Request cancelled.');
  };

  const endSession = async () => {
    setBusy(true);
    try {
      await apiRef.current
        ?.stopSessionAsReceiver(
          pendingRequestId ?? undefined,
          snapshot.sessionId ?? undefined,
        )
        .catch(() => undefined);
      await secureMic.disconnect('Session ended.');
      setPendingRequestId(null);
      setFullscreen(false);
        setPlayMode(null);
    } finally {
      setBusy(false);
    }
  };

  /**
   * Per-device Audio/Video ON/OFF (authenticator card toggles).
   * Already-approved session for this device: flips the real
   * receiver audio/video track. Otherwise turning ON selects the
   * device and sends the access request — one-time Allow already
   * given, stream starts automatically. Turning OFF before
   * approval just clears the pending request choice.
   */
  const play = (mode: 'video'|'audio', senderOverride?: SenderDevice) => {
    const target = senderOverride ?? selected;
    if (!target) return;
    setPlayMode(mode);
    secureMic.setPlayIntent(mode);
    setError(null);
    const perms: RemotePermissions = mode === 'video'
      ? {audio:true, video:true, cameraSwitch:true}
      : {audio:true, video:false, cameraSwitch:false};
    setRequested(perms);
    if (approved && selected?.deviceId === target.deviceId) {
      void secureMic.setReceiverAudioOn(true);
      void secureMic.setReceiverVideoOn(mode==='video');
    } else {
      void requestAccess(target, perms);
    }
  };

  const stopLive = () => {
    if (awaiting) {
      void cancelRequest();
    } else if (approved) {
      void endSession();
    } else {
      setPlayMode(null);
      setFullscreen(false);
    }
  };

  /** Video settings — existing webrtc commands. */
  const chooseQuality = (next: VideoQuality) => {
    setQuality(next);
    secureMic.setQuality(next);
    if (next === '720p' && dataSaver) {
      setDataSaverState(false);
      secureMic.setDataSaver(false);
    }
  };

  const chooseDataSaver = (on: boolean) => {
    setDataSaverState(on);
    secureMic.setDataSaver(on);
    if (on) {
      // Data saver = lowest preset (480p · 15 fps).
      setQuality('480p15');
      secureMic.setQuality('480p15');
    }
  };

  const chooseCamera = (facing: 'front' | 'rear' | 'both') => {
    setCameraFacing(facing);
    secureMic.sendCameraCommand(facing);
  };
  const toggleDeviceMedia = (
    sender: SenderDevice,
    kind: 'audio' | 'video',
    value: boolean,
  ) => {
    logAction(`toggle ${kind} ${value?'ON':'OFF'}`);
    const isSelected = selected?.deviceId === sender.deviceId;
    if (approved && isSelected) {
      if (kind === 'audio') {
        void secureMic.setReceiverAudioOn(value);
      } else {
        void secureMic.setReceiverVideoOn(value);
      }
      return;
    }
    const base: RemotePermissions = isSelected
      ? requested
      : {audio: false, video: false, cameraSwitch: false};
    // Video play includes audio + camera switch (one-time Allow);
    // requesting video with audio:false downgraded the grant and
    // showed "Audio permission not allowed".
    const next: RemotePermissions = kind === 'video' && value
      ? {audio: true, video: true, cameraSwitch: true}
      : {...base, [kind]: value};
    if (!value && kind === 'video') {
      next.cameraSwitch = false;
    }
    setSelected(sender);
    setRequested(next);
    setError(null);
    if (value) {
      setNotice('Connecting… stream starts automatically.');
      secureMic.setPlayIntent(kind === 'video' ? 'video' : 'audio');
      // Deferred so the tap handler itself does zero native work.
      setTimeout(() => {
        requestAccess(sender, next).catch(err =>
          setError(err instanceof Error ? err.message : 'Request failed.'),
        );
      }, 50);
    }
  };

  const deviceMediaValue = (
    sender: SenderDevice,
    kind: 'audio' | 'video',
  ): boolean => {
    if (approved && selected?.deviceId === sender.deviceId) {
      return kind === 'audio'
        ? snapshot.receiverAudioOn
        : snapshot.receiverVideoOn;
    }
    if (selected?.deviceId === sender.deviceId) {
      return requested[kind];
    }
    return false;
  };


  if (showSettings && session) {
    return (
      <SettingsScreen
        credentials={null}
        onCredentials={() => undefined}
        role="receiver"
        onBack={() => setShowSettings(false)}
      />
    );
  }

  /* ------------------------------------------------------ sign-in */
  if (sessionLoading) {
    return (
      <View style={styles.container}>
        <ActivityIndicator style={styles.spinner} />
      </View>
    );
  }

  if (!session) {
    return (
      <ScrollView contentContainerStyle={styles.container}>
        <View style={styles.header}>
          <Image source={appLogo} style={styles.logo} accessibilityLabel="Quickshare 2.0 logo" />
          <Text style={styles.title}>Quickshare 2.0</Text>
        </View>
        <PrimaryButton title="＋ New Device" busy onPress={() => undefined} />
        <Text style={styles.section}>Connected Devices (0)</Text>
        <ActivityIndicator style={styles.spinner} />
        {error ? <Text style={styles.error}>{error}</Text> : null}
      </ScrollView>
    );
  }

  /* ---------------------------------------------------- dashboard */
  const selectedName = selected ? displayName(selected) : '';
  const activeCamera = cameraFacing ?? snapshot.cameraFacing;
  const liveControls = (
    <>
      <Text style={styles.label}>Sender camera</Text>
      <View style={styles.rowButtons}>
        {(['front', 'rear', 'both'] as const).map(facing => (
          <View key={facing} style={styles.rowButton}>
            <PrimaryButton
              title={facing === 'front' ? 'Front' : facing === 'rear' ? 'Rear' : 'Both'}
              variant={activeCamera === facing ? 'primary' : 'secondary'}
              disabled={!approved || !granted.cameraSwitch || !granted.video}
              onPress={() => chooseCamera(facing)}
            />
          </View>
        ))}
      </View>
      <Text style={styles.label}>Video quality</Text>
      <View style={styles.rowButtons}>
        {(Object.keys(VIDEO_QUALITY_PRESETS) as VideoQuality[]).map(q => (
          <View key={q} style={styles.rowButton}>
            <PrimaryButton
              title={VIDEO_QUALITY_PRESETS[q].label}
              variant={quality === q ? 'primary' : 'secondary'}
              onPress={() => chooseQuality(q)}
            />
          </View>
        ))}
      </View>
      <ToggleRow
        label="Data saver"
        description="Lowest quality (480p · 15 fps), less data."
        value={dataSaver}
        onChange={chooseDataSaver}
      />
      {!approved ? (
        <Text style={styles.meta}>
          Camera switching works once the stream is connected.
        </Text>
      ) : null}
    </>
  );

  const recordControls = (
    <>
      {recording ? <Text style={styles.error}>● REC — recording on this phone</Text> : null}
      <PrimaryButton
        title={recording ? '⏹ Stop recording' : '⏺ Record'}
        variant={recording ? 'danger' : 'secondary'}
        onPress={() => void toggleRecord()}
      />
      {recordMsg ? <Text style={styles.meta}>{recordMsg}</Text> : null}
    </>
  );

  const stopBackControls = (
    <PrimaryButton title="⏹ Stop" variant="danger" busy={busy} onPress={stopLive} />
  );

  const streamStatus = awaiting
    ? 'Connecting… stream starts automatically.'
    : approved
      ? snapshot.streamState === 'live'
        ? '● Live — stream connected.'
        : snapshot.streamState === 'error'
          ? `Error: ${snapshot.error ?? 'stream failed'}`
          : 'Connecting… waiting for sender stream.'
      : snapshot.sessionRequestState === 'denied'
        ? 'Sender denied or the request expired. Tap Play to try again.'
        : busy
          ? 'Connecting…'
          : 'Not connected yet. Tap Play — sender already allowed once, stream starts automatically.';

  if (fullscreen && selected) {
    return (
      <View style={styles.fullscreenRoot}>
        {snapshot.remoteStreamUrl && snapshot.receiverVideoOn ? (
          <RTCView
            streamURL={snapshot.remoteStreamUrl}
            style={styles.fullscreenVideo}
            objectFit="contain" mirror={false} zOrder={1}
          />
        ) : (
          <Text style={styles.fullscreenEmpty}>Video is off or not received yet.</Text>
        )}
        <View style={styles.fullscreenControls}>
          <Text style={styles.cardTitle}>{selectedName}</Text>
          <StatusPill connectionState={snapshot.connectionState} liveLabel="receiving" />
          {recordControls}
          {liveControls}
          <PrimaryButton
            title="⛶ Exit fullscreen"
            variant="secondary"
            onPress={() => setFullscreen(false)}
          />
          {stopBackControls}
        </View>
      </View>
    );
  }

  const codeMinutes = Math.floor(codeSecondsLeft / 60);
  const codeSeconds = String(codeSecondsLeft % 60).padStart(2, '0');
  const codeExpired = Boolean(addCode) && codeSecondsLeft <= 0;

  const formatSenderBattery = (sender: SenderDevice): string | null => {
    if (typeof sender.batteryLevel !== 'number') return null;
    return `${sender.isCharging ? '⚡' : '🔋'} ${sender.batteryLevel}%`;
  };

  const formatSyncInfo = (sender: SenderDevice): string => {
    if (!sender.online) {
      return sender.lastSyncAt
        ? `offline · last sync ${new Date(sender.lastSyncAt).toLocaleTimeString()}`
        : 'offline';
    }
    const base =
      sender.syncState === 'paused_call'
        ? 'paused for phone call'
        : sender.syncState === 'buffering'
          ? 'buffering locally'
          : sender.syncState === 'reconnecting'
            ? 'reconnecting…'
            : 'synced';
    if (!sender.lastSyncAt) return base;
    const ms = Date.parse(sender.lastSyncAt);
    if (!Number.isFinite(ms)) return base;
    const secs = Math.max(0, Math.floor((nowMs - ms) / 1000));
    return secs < 5 ? `${base} · just now` : `${base} · ${secs}s ago`;
  };

  const dashboardSyncText =
    dashboardSync.state === 'synced'
      ? `● Synced${dashboardSync.lastSyncAt ? ` · ${Math.max(0, Math.floor((nowMs - dashboardSync.lastSyncAt) / 1000))}s ago` : ''}`
      : dashboardSync.state === 'reconnecting'
        ? `↻ Reconnecting (attempt #${dashboardSync.attempt})…`
        : '○ Syncing…';

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <View style={styles.header}>
        <Image source={appLogo} style={styles.logo} accessibilityLabel="Quickshare 2.0 logo" />
        <View style={{flex: 1}}>
          <Text style={styles.title}>Quickshare 2.0</Text>
          <Text style={styles.meta}>{dashboardSyncText}</Text>
        </View>
      </View>
      <PrimaryButton title="＋ New Device" onPress={openAddDevice} />
      {notice ? <Text style={styles.notice}>{notice}</Text> : null}
      {snapshot.notice ? <Text style={styles.notice}>{snapshot.notice}</Text> : null}
      {snapshot.bufferNotice ? <Text style={styles.notice}>{snapshot.bufferNotice}</Text> : null}
      {snapshot.error ? <Text style={styles.error}>{snapshot.error}</Text> : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}

      {showAddDevice ? (
        <View style={styles.addPanel}>
          <Text style={styles.section}>Add device</Text>
          <Text style={styles.body}>
            On the sender phone, open Quickshare 2.0, type this code and
            tap Connect. That connects the device to you — live
            audio/video still needs Allow on the sender phone.
          </Text>
          {addCode && !codeExpired ? (
            <>
              <View style={styles.otpRow}>
                {addCode.split('').map((digit, index) => (
                  <View key={index} style={styles.otpBox}>
                    <Text style={styles.otpDigit}>{digit}</Text>
                  </View>
                ))}
              </View>
              <Text style={styles.body}>
                Expires in {codeMinutes}:{codeSeconds} · single-use
              </Text>
              <PrimaryButton title="Copy key" onPress={copyCode} />
            </>
          ) : codeExpired ? (
            <>
              <Text style={styles.error}>
                This code has expired. Generate a new one.
              </Text>
              <PrimaryButton
                title="Generate new code"
                busy={busy}
                onPress={() => void generateAddCode()}
              />
            </>
          ) : (
            <ActivityIndicator style={styles.spinner} />
          )}
          <PrimaryButton
            title="Close"
            variant="secondary"
            onPress={() => {
              setShowAddDevice(false);
              setAddCode(null);
              setCodeSecondsLeft(0);
            }}
          />
        </View>
      ) : null}

      <Text style={styles.section}>Connected Devices ({senders.length})</Text>
      {senders.length === 0 ? (
        <InfoCard
          title="No devices yet"
          body={
            isAdmin
              ? 'Tap New Device above, then type the 6-digit key on the sender phone and tap Connect there.'
              : 'Tap New Device above to connect a sender.'
          }
        />
      ) : (
        senders.map((sender, index) => {
          const isSelected = selected?.deviceId === sender.deviceId;
          const liveHere = (approved || awaiting) && isSelected;
          const name = displayName(sender, index);
          const bat = formatSenderBattery(sender);
          const batLow = typeof sender.batteryLevel === 'number' && sender.batteryLevel <= 20 && !sender.isCharging;
          return (
            <Pressable
              key={sender.deviceId}
              style={styles.card}
              accessibilityRole="button"
              accessibilityLabel={`${name}, ${sender.online ? 'online' : 'offline'}`}
              onLongPress={() => { if (isAdmin) deleteSender(sender); }}
              onPress={() => {
                setSelected(sender);
                setRequested(intersectPermissions({audio:true,video:true,cameraSwitch:true}, sender.permissions));
              }}>
              <View style={styles.deviceRow}>
                <Text style={[styles.cardTitle, {flex: 1}]}>
                  {sender.online ? '● ' : '○ '}
                  {name} · {sender.online ? 'online' : 'offline'}
                  {sender.sessionActive || liveHere ? ' · LIVE' : ''}
                </Text>
                {bat ? (
                  <Text style={[styles.batteryBadge, batLow && styles.batteryBadgeLow]}>
                    {bat}
                  </Text>
                ) : null}
              </View>
              <Text style={styles.meta}>
                {formatSyncInfo(sender)}
                {sender.bufferedChunks ? ` · ${sender.bufferedChunks} buffered` : ''}
                {' · Tap device for Live View'}
              </Text>
            </Pressable>
          );
        })
      )}

      {selected ? (
        <View style={styles.card}>
          <View style={styles.deviceRow}>
            <Text style={[styles.section, {flex: 1, marginTop: 0}]}>Live View — {selectedName}</Text>
            {formatSenderBattery(selected) ? (
              <Text style={[
                styles.batteryBadge,
                typeof selected.batteryLevel === 'number' && selected.batteryLevel <= 20 && !selected.isCharging
                  ? styles.batteryBadgeLow
                  : null,
              ]}>
                {formatSenderBattery(selected)}
              </Text>
            ) : null}
          </View>
          <Text style={styles.body}>
            {selected.online ? '● online' : '○ offline'} · {formatSyncInfo(selected)}
          </Text>
          {snapshot.syncState === 'reconnecting' ? (
            <Text style={styles.notice}>
              ↻ Auto-reconnecting stream (attempt #{Math.max(1, snapshot.reconnectAttempt)})…
            </Text>
          ) : null}
          <Text style={styles.body}>{streamStatus}</Text>
          {awaiting || (busy && !approved) ? (
            <ActivityIndicator style={styles.spinner} />
          ) : null}
          {snapshot.remoteStreamUrl && snapshot.receiverVideoOn ? (
            <RTCView
              streamURL={snapshot.remoteStreamUrl}
              style={styles.preview}
              objectFit="contain" mirror={false} zOrder={1}
            />
          ) : (
            <View style={styles.previewPlaceholder}>
              <Text style={styles.placeholderText}>
                {approved && snapshot.receiverVideoOn
                  ? 'Waiting for video from sender…'
                  : 'Video will appear here once connected.'}
              </Text>
            </View>
          )}
          <PrimaryButton
            title="▶ Play Video (video + audio)"
            busy={busy && !approved}
            disabled={!selected.online && !approved}
            onPress={() => play('video')}
          />
          <PrimaryButton
            title="▶ Play Audio only"
            variant="secondary"
            busy={busy && !approved}
            disabled={!selected.online && !approved}
            onPress={() => play('audio')}
          />
          {!selected.online && !approved ? (
            <Text style={styles.meta}>Sender is offline — it reconnects automatically when internet returns.</Text>
          ) : null}
          <PrimaryButton
            title="⛶ Fullscreen"
            variant="secondary"
            onPress={() => setFullscreen(true)}
          />
          {recordControls}
          {liveControls}
          {stopBackControls}
          {isAdmin ? (
            <PrimaryButton
              title="Delete device"
              variant="danger"
              onPress={() => deleteSender(selected)}
            />
          ) : null}
        </View>
      ) : null}

    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {padding: 20},
  header: {flexDirection: 'row', alignItems: 'center', marginBottom: 8},
  logo: {width: 48, height: 48, borderRadius: 12, marginRight: 12},
  title: {fontSize: 28, fontWeight: '800', color: '#f2fff6', flex: 1},
  plusButton: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: '#22c55e',
    alignItems: 'center',
    justifyContent: 'center',
  },
  plusLabel: {color: '#ffffff', fontSize: 30, fontWeight: '700', lineHeight: 34},
  addPanel: {
    borderWidth: 2,
    borderColor: '#22c55e',
    borderRadius: 16,
    padding: 16,
    marginVertical: 12,
    backgroundColor: '#0d2016',
    alignItems: 'stretch',
  },
  otpRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginVertical: 14,
  },
  otpBox: {
    flex: 1,
    marginHorizontal: 3,
    paddingVertical: 14,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#22c55e',
    backgroundColor: '#07110c',
    alignItems: 'center',
  },
  otpDigit: {fontSize: 34, fontWeight: '800', color: '#f2fff6'},
  deviceCode: {
    fontSize: 32,
    fontWeight: '800',
    letterSpacing: 6,
    color: '#f2fff6',
    marginVertical: 6,
  },
  section: {
    fontSize: 18,
    fontWeight: '800',
    color: '#f2fff6',
    marginTop: 16,
    marginBottom: 4,
  },
  label: {fontSize: 14, fontWeight: '600', color: '#f2fff6', marginVertical: 6},
  body: {fontSize: 14, lineHeight: 20, color: '#c7d8cd', marginVertical: 3},
  meta: {fontSize: 12, lineHeight: 17, color: '#8fa89a', marginVertical: 2},
  spinner: {marginVertical: 12},
  card: {
    backgroundColor:'#0a1a12',
    borderWidth: 1,
    borderColor: '#1d3a2a',
    borderRadius: 12,
    padding: 12,
    marginVertical: 6,
  },
  cardTitle: {fontSize: 16, fontWeight: '700', color: '#f2fff6'},
  deviceRow: {flexDirection: 'row', alignItems: 'center'},
  deviceMain: {flex: 1, paddingVertical: 4},
  audioStatus: {
    fontSize: 22,
    fontWeight: '800',
    color: '#f2fff6',
    marginBottom: 8,
    textAlign: 'center',
  },
  preview: {
    width: '100%',
    height: 260,
    borderRadius: 12,
    marginVertical: 10,
    backgroundColor: '#111827',
  },
  previewPlaceholder: {
    width: '100%',
    height: 180,
    borderRadius: 12,
    marginVertical: 10,
    backgroundColor: '#111827',
    alignItems: 'center',
    justifyContent: 'center',
  },
  placeholderText: {color: '#c7d8cd', fontSize: 15},
  fullscreenRoot: {flex: 1, backgroundColor: '#000000'},
  fullscreenVideo: {position: 'absolute', top: 0, left: 0, right: 0, bottom: 0},
  fullscreenEmpty: {color: '#c7d8cd', textAlign: 'center', marginTop: 80, fontSize: 16},
  fullscreenControls: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(7,17,12,0.96)', borderTopWidth:1, borderTopColor:'#1d3a2a',
    padding: 16,
  },
  rowButtons: {flexDirection: 'row'},
  rowButton: {flex: 1, marginHorizontal: 4},
  hero:{alignItems:'center',paddingVertical:28},
  heroLogo:{width:96,height:96,borderRadius:24,marginBottom:14},
  heroTitle:{fontSize:36,fontWeight:'800',color:'#f2fff6'},
  heroAccent:{color:'#22c55e'},
  heroSub:{fontSize:15,color:'#8fa89a',marginTop:6},
  statCard:{flex:1,marginHorizontal:4,backgroundColor:'#0d2016',borderWidth:1,borderColor:'#1d3a2a',borderRadius:14,padding:12,alignItems:'center'},
  statNum:{fontSize:24,fontWeight:'800',color:'#22c55e'},
  tabs:{flexDirection:'row',backgroundColor:'#0d2016',borderRadius:999,padding:4,marginVertical:8},
  tab:{flex:1,textAlign:'center',color:'#c7d8cd',paddingVertical:8,borderRadius:999,fontWeight:'700',overflow:'hidden'},
  tabOn:{backgroundColor:'#22c55e',color:'#ffffff'},
  notice: {color: '#22c55e', marginVertical: 6, lineHeight: 20},
  error: {color: '#ef4444', marginVertical: 6, lineHeight: 20},
  batteryBadge: {
    fontSize: 12,
    fontWeight: '700',
    color: '#c7d8cd',
    backgroundColor: '#0d2016',
    borderWidth: 1,
    borderColor: '#2a4a38',
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 3,
    overflow: 'hidden',
  },
  batteryBadgeLow: {
    color: '#f87171',
    borderColor: '#ef4444',
  },
});
