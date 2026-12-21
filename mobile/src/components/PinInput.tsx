import React from 'react';
import {StyleSheet, Text, TextInput, View} from 'react-native';
import {PAIRING_CODE_LENGTH} from '../config';

interface Props {
  label: string;
  value: string;
  onChangeText: (value: string) => void;
  placeholder?: string;
  secure?: boolean;
  maxLength?: number;
  autoCapitalize?: 'none' | 'characters';
}

/**
 * 6-digit pairing-code entry (digits only). Name kept from the old
 * PIN component; there is no PIN anywhere in either app now.
 */
export function PinInput({
  label,
  value,
  onChangeText,
  placeholder = '123456',
  secure = false,
  maxLength = PAIRING_CODE_LENGTH,
}: Props): React.JSX.Element {
  return (
    <View style={styles.container}>
      <Text style={styles.label}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        value={value}
        onChangeText={(text: string) => onChangeText(text.replace(/\D/g, ''))}
        placeholder={placeholder}
        secureTextEntry={secure}
        keyboardType="number-pad"
        autoCapitalize="none"
        autoCorrect={false}
        maxLength={maxLength}
        style={styles.input}
      />
    </View>
  );
}

/** Preferred name for new code. */
export const CodeInput = PinInput;

const styles = StyleSheet.create({
  container: {marginVertical: 8},
  label: {fontSize: 14, fontWeight: '600', color: '#f2fff6', marginBottom: 6},
  input: {
    borderWidth: 1,
    borderColor: '#9ca3af',
    borderRadius: 12,
    paddingVertical: 12,
    paddingHorizontal: 14,
    fontSize: 24,
    letterSpacing: 8,
    textAlign: 'center',
    color: '#f2fff6',
    backgroundColor: '#07110c',
  },
});
