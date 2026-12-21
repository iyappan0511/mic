import React from 'react';
import {StyleSheet, Text, View} from 'react-native';
import type {RemotePermissions} from '../types';
import {ToggleRow} from './ToggleRow';

interface Props {
  value: RemotePermissions;
  onChange: (value: RemotePermissions) => void;
  /** Disable toggles the other layer did not grant (cannot widen). */
  max?: RemotePermissions;
  title?: string;
}

/**
 * The three separate remote-access permission toggles — audio,
 * video, and camera switch are always granted independently.
 */
export function PermissionToggles({
  value,
  onChange,
  max,
  title = 'Permissions',
}: Props): React.JSX.Element {
  return (
    <View>
      <Text style={styles.title}>{title}</Text>
      <ToggleRow
        label="Audio"
        description="Receiver can hear this phone's microphone."
        value={value.audio}
        disabled={max ? !max.audio : false}
        onChange={audio => onChange({...value, audio})}
      />
      <ToggleRow
        label="Video"
        description="Receiver can see this phone's camera."
        value={value.video}
        disabled={max ? !max.video : false}
        onChange={video =>
          onChange({
            ...value,
            video,
            // No video => camera switch is meaningless.
            cameraSwitch: video ? value.cameraSwitch : false,
          })
        }
      />
      <ToggleRow
        label="Camera switch"
        description="Receiver can switch front / rear / both cameras."
        value={value.cameraSwitch}
        disabled={(max ? !max.cameraSwitch : false) || !value.video}
        onChange={cameraSwitch => onChange({...value, cameraSwitch})}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  title: {fontSize: 16, fontWeight: '800', color: '#f2fff6', marginTop: 10},
});
