import React, {useState} from 'react';
import {ScrollView, StyleSheet, Text} from 'react-native';
import {InfoCard} from '../components/InfoCard';
import {PinInput} from '../components/PinInput';
import {PrimaryButton} from '../components/PrimaryButton';
import {APP_ROLE} from '../config';
import type {Navigate} from '../navigation/types';

interface Props {
  navigate: Navigate;
}

/**
 * Pairing explainer (development/unlocked builds only — the locked
 * Sender and Receiver apps pair from their own dashboards). Pairing
 * does NOT start mic, camera, or listening.
 */
export function PairingScreen({navigate}: Props): React.JSX.Element {
  const [code, setCode] = useState('');
  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text style={styles.title}>Pair two phones</Text>
      <InfoCard
        title="1. On the sender phone"
        body="Open Quickshare 2.0 Sender and tap “Add Receiver +”. It shows a 6-digit code for about 2 minutes. Mic and camera stay off."
      />
      <InfoCard
        title="2. On the receiver phone"
        body="Sign in as Super Admin, enter the code, then Allow the pairing request on the sender with the audio/video/camera-switch permissions you want."
      />
      <InfoCard
        title="3. Access is per-request"
        body="Each live session is requested from Quickshare 2.0 Receiver and Allowed or Denied on the sender. Either side can stop at any time."
      />
      {APP_ROLE !== 'sender' ? (
        <>
          <PinInput
            label="6-digit pairing code from the sender"
            value={code}
            onChangeText={setCode}
          />
          <PrimaryButton
            title="Continue as receiver"
            disabled={code.length !== 6}
            onPress={() => navigate({name: 'receiver', initialCode: code})}
          />
        </>
      ) : null}
      {APP_ROLE !== 'receiver' ? (
        <PrimaryButton
          title="This is the sender phone"
          variant="secondary"
          onPress={() => navigate({name: 'sender'})}
        />
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {padding: 20},
  title: {fontSize: 26, fontWeight: '800', color: '#f2fff6', marginBottom: 8},
});
