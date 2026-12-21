import React, {useEffect, useState} from 'react';
import {ScrollView, StyleSheet, Text, View} from 'react-native';
import {InfoCard} from '../components/InfoCard';
import {PermissionToggles} from '../components/PermissionToggles';
import {PrimaryButton} from '../components/PrimaryButton';
import {TextField} from '../components/TextField';
import {ToggleRow} from '../components/ToggleRow';
import {APP_ROLE, VIDEO_QUALITY_PRESETS} from '../config';
import {requestNotificationPermission} from '../services/permissions';
import {
  loadSettings,
  saveSettings,
  type AppSettings,
} from '../services/settings';
import {secureMic} from '../services/webrtc';
import type {AudioQuality, Credentials, Role, VideoQuality} from '../types';

interface Props {
  credentials: Credentials | null;
  onCredentials: (credentials: Credentials | null) => void;
  role: Role;
  onBack: () => void;
}

function ChipRow<T extends string>({
  options,
  value,
  onChange,
}: {
  options: Array<{value: T; label: string}>;
  value: T;
  onChange: (value: T) => void;
}): React.JSX.Element {
  return (
    <View style={styles.rowButtons}>
      {options.map(option => (
        <View key={option.value} style={styles.rowButton}>
          <PrimaryButton
            title={option.label}
            variant={value === option.value ? 'primary' : 'secondary'}
            onPress={() => onChange(option.value)}
          />
        </View>
      ))}
    </View>
  );
}

/**
 * Settings for either locked app. No PIN and no account controls
 * here: the Sender has no account at all, and Receiver account
 * actions live on the Receiver dashboard.
 */
export function SettingsScreen({
  credentials,
  role,
  onBack,
}: Props): React.JSX.Element {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    void loadSettings(role).then(setSettings);
  }, [role]);

  if (!settings) {
    return (
      <ScrollView contentContainerStyle={styles.container}>
        <Text style={styles.title}>Settings</Text>
        <Text style={styles.body}>Loading…</Text>
      </ScrollView>
    );
  }

  const patch = async (partial: Partial<AppSettings>) => {
    const next = {...settings, ...partial};
    setSettings(next);
    await saveSettings(next);
    if (partial.remotePermissions) {
      secureMic.setRemotePermissions(partial.remotePermissions);
    }
  };

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text style={styles.title}>Settings</Text>
      <Text style={styles.body}>
        {role === 'sender' ? 'Quickshare 2.0 Sender' : 'Quickshare 2.0 Receiver'}
        {APP_ROLE !== 'unlocked'
          ? ' (role locked in this app)'
          : ' (development build)'}
      </Text>
      {notice ? <Text style={styles.notice}>{notice}</Text> : null}

      <TextField
        label="Name for this device"
        value={settings.deviceName}
        onChangeText={deviceName => setSettings({...settings, deviceName})}
      />
      <PrimaryButton
        title="Save device name"
        variant="secondary"
        onPress={() =>
          void patch({deviceName: settings.deviceName}).then(() =>
            setNotice('Device name saved. It applies from the next registration/refresh.'),
          )
        }
      />
      {credentials ? (
        <Text style={styles.meta}>Device ID: {credentials.deviceId}</Text>
      ) : null}

      <ToggleRow
        label="Auto-reconnect"
        description="Restore signaling/ICE for a session already explicitly started or approved. Never starts mic, camera, or listening by itself."
        value={settings.autoReconnect}
        onChange={autoReconnect => void patch({autoReconnect})}
      />
      <ToggleRow
        label="Local audio buffering"
        description="Buffer audio locally on the sender when connection drops and sync/replay it automatically once reconnected."
        value={settings.localAudioBuffer}
        onChange={localAudioBuffer => void patch({localAudioBuffer})}
      />
      <ToggleRow
        label="Notifications"
        description="Persistent live notification with Stop (sender). Turning this off may hide it on Android 13+."
        value={settings.notifications}
        onChange={notifications => {
          void patch({notifications});
          if (notifications) {
            void requestNotificationPermission();
          }
        }}
      />

      <Text style={styles.section}>Audio quality</Text>
      <ChipRow<AudioQuality>
        options={[
          {value: 'opus-32', label: 'Opus 32 kbps'},
          {value: 'opus-64', label: 'Opus 64 kbps'},
        ]}
        value={settings.audioQuality}
        onChange={audioQuality => void patch({audioQuality})}
      />
      <Text style={styles.section}>Video quality</Text>
      <ChipRow<VideoQuality>
        options={(Object.keys(VIDEO_QUALITY_PRESETS) as VideoQuality[]).map(
          quality => ({
            value: quality,
            label: VIDEO_QUALITY_PRESETS[quality].label,
          }),
        )}
        value={settings.videoQuality}
        onChange={videoQuality => {
          void patch({videoQuality});
          secureMic.setQuality(videoQuality);
        }}
      />

      {role === 'sender' ? (
        <PermissionToggles
          title="Default remote permissions"
          value={settings.remotePermissions}
          onChange={remotePermissions => void patch({remotePermissions})}
        />
      ) : (
        <InfoCard
          title="Permissions"
          body="What you may access is set by the Super Admin assignment and by the sender's Allow on each request. Audio, video, and camera switch are separate."
        />
      )}

      <InfoCard
        title="Privacy"
        body={
          'Mic and camera never turn on by themselves. The sender ' +
          'starts explicitly or Allows a specific request; while live, ' +
          'Android shows a persistent notification with Stop.'
        }
      />
      <PrimaryButton title="Back" variant="secondary" onPress={onBack} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {padding: 20},
  title: {fontSize: 26, fontWeight: '800', color: '#f2fff6'},
  section: {
    fontSize: 16,
    fontWeight: '800',
    color: '#f2fff6',
    marginTop: 14,
    marginBottom: 4,
  },
  body: {fontSize: 14, lineHeight: 20, color: '#c7d8cd', marginVertical: 3},
  meta: {fontSize: 12, lineHeight: 17, color: '#8fa89a', marginVertical: 2},
  rowButtons: {flexDirection: 'row'},
  rowButton: {flex: 1, marginHorizontal: 4},
  notice: {color: '#22c55e', marginVertical: 6, lineHeight: 20},
});
