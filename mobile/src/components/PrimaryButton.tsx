import React from 'react';
import {ActivityIndicator, Pressable, StyleSheet, Text} from 'react-native';

interface Props {
  title: string;
  onPress: () => void;
  variant?: 'primary' | 'danger' | 'secondary';
  disabled?: boolean;
  busy?: boolean;
}

export function PrimaryButton({
  title,
  onPress,
  variant = 'primary',
  disabled = false,
  busy = false,
}: Props): React.JSX.Element {
  const isDisabled = disabled || busy;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{disabled: isDisabled}}
      disabled={isDisabled}
      onPress={onPress}
      style={({pressed}: {pressed: boolean}) => [
        styles.button,
        variant === 'primary' && styles.primary,
        variant === 'danger' && styles.danger,
        variant === 'secondary' && styles.secondary,
        pressed && styles.pressed,
        isDisabled && styles.disabled,
      ]}>
      {busy ? (
        <ActivityIndicator color="#ffffff" />
      ) : (
        <Text
          style={[
            styles.label,
            variant === 'secondary' && styles.secondaryLabel,
          ]}>
          {title}
        </Text>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    borderRadius: 12,
    paddingVertical: 14,
    paddingHorizontal: 20,
    alignItems: 'center',
    marginVertical: 6,
  },
  primary: {backgroundColor: '#22c55e'},
  danger: {backgroundColor: '#ef4444'},
  secondary: {backgroundColor: '#1d3a2a'},
  pressed: {opacity: 0.85},
  disabled: {opacity: 0.45},
  label: {color: '#ffffff', fontSize: 16, fontWeight: '600'},
  secondaryLabel: {color: '#f2fff6'},
});
