import React from 'react';
import {Pressable, StyleSheet, Text, View} from 'react-native';
import type {PairedDevice} from '../types';

interface Props {
  device: PairedDevice;
  /** Revoke/remove (DELETE /api/devices/:id). Hidden for this device. */
  onRemove?: (device: PairedDevice) => void;
  removeLabel?: string;
}

export function DeviceRow({
  device,
  onRemove,
  removeLabel = 'Remove',
}: Props): React.JSX.Element {
  const meta = [
    device.role,
    device.online === undefined ? null : device.online ? 'online' : 'offline',
    device.platform,
    device.lastSeenAt ? `last seen ${device.lastSeenAt}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <View style={styles.row}>
      <View style={styles.details}>
        <Text style={styles.name}>
          {device.name}
          {device.isThisDevice ? ' (this device)' : ''}
        </Text>
        <Text style={styles.meta}>{meta || device.id}</Text>
      </View>
      {onRemove && !device.isThisDevice ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => onRemove(device)}
          style={styles.action}>
          <Text style={styles.removeLabel}>{removeLabel}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#2a4a38',
  },
  details: {flex: 1},
  name: {fontSize: 16, fontWeight: '600', color: '#f2fff6'},
  meta: {fontSize: 13, color: '#8fa89a', marginTop: 2},
  action: {paddingVertical: 8, paddingHorizontal: 10},
  removeLabel: {color: '#ef4444', fontWeight: '700'},
});
