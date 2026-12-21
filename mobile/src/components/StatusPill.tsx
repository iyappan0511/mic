import React from 'react';
import {StyleSheet, Text, View} from 'react-native';
import type {ConnectionState, MicStatus} from '../types';

const LABELS: Record<ConnectionState, string> = {
  ONLINE: 'Online — not streaming',
  CONNECTING: 'Connecting…',
  LIVE: '● LIVE',
  RECONNECTING: 'Reconnecting…',
  DISCONNECTED: 'Disconnected',
  PERMISSION_REQUIRED: 'Permission required',
};

interface Props {
  status?: MicStatus;
  connectionState?: ConnectionState;
  liveLabel?: string;
}

export function StatusPill({
  connectionState,
  liveLabel,
}: Props): React.JSX.Element {
  const state = connectionState ?? 'DISCONNECTED';
  const live = state === 'LIVE';
  const label = live && liveLabel ? `● LIVE — ${liveLabel}` : LABELS[state];
  return (
    <View style={[styles.pill, live ? styles.live : styles.idle]}>
      <Text style={[styles.text, live ? styles.liveText : styles.idleText]}>
        {label}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  pill: {
    alignSelf: 'flex-start',
    borderRadius: 999,
    paddingVertical: 6,
    paddingHorizontal: 12,
    marginVertical: 8,
  },
  live: {backgroundColor: '#2a1215'},
  idle: {backgroundColor: '#1d3a2a'},
  text: {fontSize: 14, fontWeight: '700'},
  liveText: {color: '#ef4444'},
  idleText: {color: '#c7d8cd'},
});
