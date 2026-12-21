import React from 'react';
import {Pressable, StyleSheet, Text, View} from 'react-native';

interface Props {
  label: string;
  description?: string;
  value: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
}

/** Accessible ON/OFF toggle row (Pressable-based, no native Switch). */
export function ToggleRow({
  label,
  description,
  value,
  onChange,
  disabled = false,
}: Props): React.JSX.Element {
  return (
    <View style={styles.row}>
      <View style={styles.text}>
        <Text style={styles.label}>{label}</Text>
        {description ? <Text style={styles.description}>{description}</Text> : null}
      </View>
      <Pressable
        accessibilityRole="switch"
        accessibilityLabel={label}
        accessibilityState={{checked: value, disabled}}
        disabled={disabled}
        onPress={() => onChange(!value)}
        style={[styles.toggle, value ? styles.on : styles.off, disabled && styles.disabled]}>
        <Text style={[styles.toggleLabel, value ? styles.onLabel : styles.offLabel]}>
          {value ? 'ON' : 'OFF'}
        </Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#1d3a2a',
  },
  text: {flex: 1, paddingRight: 12},
  label: {fontSize: 16, fontWeight: '600', color: '#f2fff6'},
  description: {fontSize: 13, color: '#8fa89a', marginTop: 2, lineHeight: 18},
  toggle: {
    minWidth: 64,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 999,
    alignItems: 'center',
  },
  on: {backgroundColor: '#22c55e'},
  off: {backgroundColor: '#1d3a2a'},
  disabled: {opacity: 0.45},
  toggleLabel: {fontSize: 14, fontWeight: '800'},
  onLabel: {color: '#ffffff'},
  offLabel: {color: '#c7d8cd'},
});
