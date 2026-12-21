import React, {useEffect, useState} from 'react';
import {Alert, ScrollView, StyleSheet, Text, View} from 'react-native';
import {InfoCard} from '../components/InfoCard';
import {PermissionToggles} from '../components/PermissionToggles';
import {PrimaryButton} from '../components/PrimaryButton';
import {TextField} from '../components/TextField';
import type {ApiClient} from '../services/api';
import type {
  LogEntry,
  RemotePermissions,
  SenderDevice,
  SubReceiver,
} from '../types';
import {NO_PERMISSIONS} from '../types';

function expiryFromDays(daysText: string): string | null {
  const days = Number(daysText);
  if (!daysText.trim() || !Number.isFinite(days) || days <= 0) {
    return null;
  }
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

function AssignmentEditor({
  api,
  sub,
  senders,
  onChanged,
  onError,
}: {
  api: ApiClient;
  sub: SubReceiver;
  senders: SenderDevice[];
  onChanged: () => Promise<void>;
  onError: (message: string) => void;
}): React.JSX.Element {
  const [draft, setDraft] = useState<
    Record<string, {permissions: RemotePermissions; expiryDays: string}>
  >(() => {
    const initial: Record<
      string,
      {permissions: RemotePermissions; expiryDays: string}
    > = {};
    for (const assignment of sub.assignments) {
      initial[assignment.senderDeviceId] = {
        permissions: assignment.permissions,
        expiryDays: '',
      };
    }
    return initial;
  });
  const [busy, setBusy] = useState(false);

  const draftFor = (senderId: string) =>
    draft[senderId] ?? {permissions: {...NO_PERMISSIONS}, expiryDays: ''};

  const save = async (sender: SenderDevice) => {
    const entry = draftFor(sender.deviceId);
    const existing = sub.assignments.find(
      a => a.senderDeviceId === sender.deviceId,
    );
    setBusy(true);
    try {
      await api.assignSender(sub.id, {
        id: existing?.id,
        senderDeviceId: sender.deviceId,
        permissions: entry.permissions,
        expiresAt: expiryFromDays(entry.expiryDays),
      });
      await onChanged();
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Assignment failed.');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (sender: SenderDevice) => {
    const existing = sub.assignments.find(
      a => a.senderDeviceId === sender.deviceId,
    );
    if (!existing?.id) {
      onError('Assignment id unknown — refresh and try again.');
      return;
    }
    setBusy(true);
    try {
      await api.unassignSender(existing.id);
      await onChanged();
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Unassign failed.');
    } finally {
      setBusy(false);
    }
  };

  if (senders.length === 0) {
    return <Text style={styles.body}>No sender devices to assign yet.</Text>;
  }
  return (
    <View>
      <Text style={styles.subSection}>Assign senders to {sub.name}</Text>
      {senders.map(sender => {
        const assigned = sub.assignments.some(
          a => a.senderDeviceId === sender.deviceId,
        );
        const entry = draftFor(sender.deviceId);
        return (
          <View key={sender.deviceId} style={styles.card}>
            <Text style={styles.cardTitle}>
              {sender.name} {assigned ? '(assigned)' : ''}
            </Text>
            <Text style={styles.meta}>
              {sender.online ? 'online' : 'offline'} · {sender.deviceId}
            </Text>
            <PermissionToggles
              title="Permissions for this Sub Receiver"
              value={entry.permissions}
              onChange={permissions =>
                setDraft({
                  ...draft,
                  [sender.deviceId]: {...entry, permissions},
                })
              }
            />
            <TextField
              label="Assignment expiry (days, blank = no expiry)"
              value={entry.expiryDays}
              onChangeText={expiryDays =>
                setDraft({...draft, [sender.deviceId]: {...entry, expiryDays}})
              }
              placeholder="30"
              keyboardType="number-pad"
            />
            <PrimaryButton
              title={assigned ? 'Update assignment' : 'Assign sender'}
              busy={busy}
              onPress={() => void save(sender)}
            />
            {assigned ? (
              <PrimaryButton
                title="Remove assignment"
                variant="danger"
                busy={busy}
                onPress={() => void remove(sender)}
              />
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

/**
 * Super Admin: Receiver Management — create/edit/disable/enable
 * Sub Receivers, reset passwords, revoke their sessions, remove
 * them, and assign senders with per-assignment permissions + expiry.
 * Sub Receivers have no public registration; accounts exist only
 * because the Super Admin created them here.
 */
export function ReceiverManagementPanel({
  api,
  subs,
  senders,
  onChanged,
}: {
  api: ApiClient;
  subs: SubReceiver[];
  senders: SenderDevice[];
  onChanged: () => Promise<void>;
}): React.JSX.Element {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [receiverId, setReceiverId] = useState('');
  const [password, setPassword] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [newPassword, setNewPassword] = useState('');

  const run = async (action: () => Promise<void>, done: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
      await onChanged();
      setNotice(done);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed.');
    } finally {
      setBusy(false);
    }
  };

  const create = () =>
    run(async () => {
      const created = await api.createSubReceiver({
        name: name.trim(),
        receiverId: receiverId.trim(),
        password,
      });
      setName('');
      setReceiverId('');
      setPassword('');
      setNotice(
        `Sub Receiver created. Receiver ID: ${created.receiverId} — ` +
          'share it with the password you set.',
      );
    }, 'Sub Receiver created.');

  return (
    <View>
      <Text style={styles.section}>Receiver Management</Text>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {notice ? <Text style={styles.notice}>{notice}</Text> : null}

      <Text style={styles.subSection}>Create Sub Receiver</Text>
      <TextField label="Name" value={name} onChangeText={setName} placeholder="e.g. Night desk" />
      <TextField
        label="Receiver ID"
        value={receiverId}
        onChangeText={setReceiverId}
        placeholder="e.g. SUB-001"
        autoCapitalize="characters"
      />
      <TextField
        label="Password (at least 8 characters)"
        value={password}
        onChangeText={setPassword}
        secure
        placeholder="Set a password for this Sub Receiver"
      />
      <PrimaryButton
        title="Create Sub Receiver"
        busy={busy}
        disabled={!name.trim() || receiverId.trim().length < 3 || password.length < 8}
        onPress={() => void create()}
      />

      <Text style={styles.subSection}>Sub Receivers ({subs.length})</Text>
      {subs.length === 0 ? (
        <InfoCard
          title="No Sub Receivers yet"
          body="Create one above, then assign which sender devices they may access, with permissions and expiry."
        />
      ) : (
        subs.map(sub => (
          <View key={sub.id} style={styles.card}>
            <Text style={styles.cardTitle}>
              {sub.name} {sub.enabled ? '' : '(disabled)'}
            </Text>
            <Text style={styles.meta}>
              Receiver ID: {sub.receiverId} · assigned senders:{' '}
              {sub.assignments.length}
              {sub.expiresAt ? ` · expires ${sub.expiresAt}` : ''}
              {sub.lastLoginAt ? ` · last sign-in ${sub.lastLoginAt}` : ''}
            </Text>
            {sub.assignments.map(assignment => (
              <Text key={assignment.senderDeviceId} style={styles.meta}>
                • {assignment.senderName ?? assignment.senderDeviceId} —{' '}
                {assignment.permissions.audio ? 'audio ' : ''}
                {assignment.permissions.video ? 'video ' : ''}
                {assignment.permissions.cameraSwitch ? 'camera-switch' : ''}
                {assignment.expiresAt ? ` · until ${assignment.expiresAt}` : ''}
              </Text>
            ))}
            <PrimaryButton
              title={expandedId === sub.id ? 'Close' : 'Manage'}
              variant="secondary"
              onPress={() => {
                setExpandedId(expandedId === sub.id ? null : sub.id);
                setEditName(sub.name);
                setNewPassword('');
              }}
            />
            {expandedId === sub.id ? (
              <View>
                <TextField label="Edit name" value={editName} onChangeText={setEditName} />
                <PrimaryButton
                  title="Save changes"
                  busy={busy}
                  disabled={!editName.trim()}
                  onPress={() =>
                    void run(
                      () =>
                        api
                          .updateSubReceiver(sub.id, {name: editName.trim()})
                          .then(() => undefined),
                      'Sub Receiver updated.',
                    )
                  }
                />
                <PrimaryButton
                  title={sub.enabled ? 'Disable' : 'Enable'}
                  variant="secondary"
                  busy={busy}
                  onPress={() =>
                    void run(
                      () => api.setSubReceiverEnabled(sub.id, !sub.enabled),
                      sub.enabled ? 'Sub Receiver disabled.' : 'Sub Receiver enabled.',
                    )
                  }
                />
                <TextField
                  label="Reset password"
                  value={newPassword}
                  onChangeText={setNewPassword}
                  secure
                  placeholder="New password"
                />
                <PrimaryButton
                  title="Reset password"
                  variant="secondary"
                  busy={busy}
                  disabled={newPassword.length < 8}
                  onPress={() =>
                    void run(async () => {
                      await api.resetSubReceiverPassword(sub.id, newPassword);
                      setNewPassword('');
                    }, 'Password reset. Existing sessions may need revoking below.')
                  }
                />
                <PrimaryButton
                  title="Revoke sessions"
                  variant="secondary"
                  busy={busy}
                  onPress={() =>
                    void run(
                      () => api.revokeSubReceiverSessions(sub.id),
                      'All sessions for this Sub Receiver were revoked.',
                    )
                  }
                />
                <AssignmentEditor
                  api={api}
                  sub={sub}
                  senders={senders}
                  onChanged={onChanged}
                  onError={setError}
                />
                <PrimaryButton
                  title="Remove Sub Receiver"
                  variant="danger"
                  busy={busy}
                  onPress={() =>
                    Alert.alert(
                      'Remove Sub Receiver?',
                      `"${sub.name}" will lose all access immediately.`,
                      [
                        {text: 'Cancel', style: 'cancel'},
                        {
                          text: 'Remove',
                          style: 'destructive',
                          onPress: () =>
                            void run(
                              () => api.removeSubReceiver(sub.id),
                              'Sub Receiver removed.',
                            ),
                        },
                      ],
                    )
                  }
                />
              </View>
            ) : null}
          </View>
        ))
      )}
    </View>
  );
}

/** Super Admin logs + session history. */
export function LogsPanel({
  api,
  isAdmin,
}: {
  api: ApiClient;
  isAdmin: boolean;
}): React.JSX.Element {
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [mode, setMode] = useState<'logs' | 'history'>('logs');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = async (nextMode: 'logs' | 'history') => {
    setMode(nextMode);
    setBusy(true);
    setError(null);
    try {
      setEntries(
        nextMode === 'logs'
          ? await api.listLogs()
          : await api.listHistory(isAdmin ? 'super_admin' : 'sub_receiver'),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load logs.');
      setEntries([]);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    void load('logs');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <ScrollView>
      <Text style={styles.section}>Logs & history</Text>
      <View style={styles.rowButtons}>
        <View style={styles.rowButton}>
          <PrimaryButton
            title="Logs"
            variant={mode === 'logs' ? 'primary' : 'secondary'}
            onPress={() => void load('logs')}
          />
        </View>
        <View style={styles.rowButton}>
          <PrimaryButton
            title="Session history"
            variant={mode === 'history' ? 'primary' : 'secondary'}
            onPress={() => void load('history')}
          />
        </View>
      </View>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {busy ? <Text style={styles.body}>Loading…</Text> : null}
      {!busy && entries.length === 0 ? (
        <Text style={styles.body}>No entries returned by the server.</Text>
      ) : (
        entries.map(entry => (
          <View key={entry.id} style={styles.card}>
            <Text style={styles.cardTitle}>{entry.action}</Text>
            <Text style={styles.meta}>
              {[entry.at, entry.actor, entry.detail]
                .filter(Boolean)
                .join(' · ')}
            </Text>
          </View>
        ))
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  section: {
    fontSize: 20,
    fontWeight: '800',
    color: '#f2fff6',
    marginTop: 14,
    marginBottom: 6,
  },
  subSection: {
    fontSize: 16,
    fontWeight: '800',
    color: '#f2fff6',
    marginTop: 14,
    marginBottom: 4,
  },
  body: {fontSize: 14, lineHeight: 20, color: '#c7d8cd', marginVertical: 3},
  meta: {fontSize: 12, lineHeight: 17, color: '#8fa89a', marginVertical: 2},
  card: {
    borderWidth: 1,
    borderColor: '#1d3a2a',
    borderRadius: 12,
    padding: 12,
    marginVertical: 6,
  },
  cardTitle: {fontSize: 16, fontWeight: '700', color: '#f2fff6'},
  rowButtons: {flexDirection: 'row'},
  rowButton: {flex: 1, marginHorizontal: 4},
  notice: {color: '#22c55e', marginVertical: 6, lineHeight: 20},
  error: {color: '#ef4444', marginVertical: 6, lineHeight: 20},
});
