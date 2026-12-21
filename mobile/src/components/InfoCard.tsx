import React from 'react';
import {StyleSheet, Text, View} from 'react-native';

interface Props {
  title: string;
  body: string;
}

export function InfoCard({title, body}: Props): React.JSX.Element {
  return (
    <View style={styles.card}>
      <Text style={styles.title}>{title}</Text>
      <Text style={styles.body}>{body}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: '#10231a',
    borderRadius: 12,
    padding: 14,
    marginVertical: 8,
  },
  title: {fontSize: 15, fontWeight: '700', color: '#f2fff6', marginBottom: 4},
  body: {fontSize: 14, lineHeight: 20, color: '#c7d8cd'},
});
