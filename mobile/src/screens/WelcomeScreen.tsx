import React, {useState} from 'react';
import {ScrollView, StyleSheet, Text} from 'react-native';
import {InfoCard} from '../components/InfoCard';
import {PrimaryButton} from '../components/PrimaryButton';
import {StatusPill} from '../components/StatusPill';
import {APP_ROLE} from '../config';
import {useCredentials} from '../hooks/useCredentials';
import {useSecureMic} from '../hooks/useSecureMic';
import type {Navigate} from '../navigation/types';
import {ReceiverScreen} from './ReceiverScreen';
import {SenderScreen} from './SenderScreen';
import {SettingsScreen} from './SettingsScreen';

interface Props {
  navigate: Navigate;
}

/**
 * Entry router for the two locked apps.
 *
 * APP_ROLE 'sender'   -> Quickshare 2.0 Sender directly. No account, no
 *                        role switcher, nothing to sign into.
 * APP_ROLE 'receiver' -> Quickshare 2.0 Receiver directly (Super Admin
 *                        ID + password login).
 * 'unlocked' is development-only and shows the chooser below.
 */
export function WelcomeScreen({navigate}: Props): React.JSX.Element {
  const snapshot = useSecureMic();
  const {credentials, setCredentials} = useCredentials();
  const [showSettings, setShowSettings] = useState(false);

  if (APP_ROLE === 'sender') {
    return (
      <SenderScreen credentials={credentials} onCredentials={setCredentials} />
    );
  }
  if (APP_ROLE === 'receiver') {
    return (
      <ReceiverScreen credentials={credentials} onCredentials={setCredentials} />
    );
  }

  if (showSettings) {
    return (
      <SettingsScreen
        credentials={credentials}
        onCredentials={setCredentials}
        role={snapshot.role ?? credentials?.role ?? 'sender'}
        onBack={() => setShowSettings(false)}
      />
    );
  }

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text style={styles.title}>Quickshare 2.0</Text>
      <Text style={styles.subtitle}>
        Development build (unlocked). Production ships as two locked
        apps: Quickshare 2.0 Sender and Quickshare 2.0 Receiver.
      </Text>
      <StatusPill connectionState={snapshot.connectionState} />
      <InfoCard
        title="No secret microphone or camera"
        body={
          'Mic and camera never turn on by themselves: the sender ' +
          'starts explicitly or Allows a specific request, with ' +
          'separate audio/video/camera-switch permissions. While ' +
          'live, Android shows a persistent notification with Stop.'
        }
      />
      <InfoCard
        title="Pairing"
        body={
          'In Quickshare 2.0 Receiver tap + to get a 6-digit code. ' +
          'Type it in Quickshare 2.0 Sender and tap Connect. ' +
          'Pairing alone starts nothing — live audio/video still ' +
          'needs Allow on the sender.'
        }
      />
      <PrimaryButton
        title="Quickshare 2.0 Sender (this phone sends)"
        onPress={() => navigate({name: 'sender'})}
      />
      <PrimaryButton
        title="Quickshare 2.0 Receiver (this phone receives)"
        variant="secondary"
        onPress={() => navigate({name: 'receiver'})}
      />
      <PrimaryButton
        title="Pair devices"
        variant="secondary"
        onPress={() => navigate({name: 'pairing'})}
      />
      <PrimaryButton
        title="Manage devices"
        variant="secondary"
        onPress={() => navigate({name: 'devices'})}
      />
      <PrimaryButton
        title="Settings"
        variant="secondary"
        onPress={() => setShowSettings(true)}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {padding: 20},
  title: {fontSize: 32, fontWeight: '800', color: '#f2fff6'},
  subtitle: {fontSize: 16, lineHeight: 22, color: '#c7d8cd', marginVertical: 8},
});
