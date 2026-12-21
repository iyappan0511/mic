import React, {useEffect, useState} from 'react';
import {
  ActivityIndicator,
  Pressable,
  SafeAreaView,
  StatusBar,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {useCredentials} from './src/hooks/useCredentials';
import {useSecureMic} from './src/hooks/useSecureMic';
import type {Route} from './src/navigation/types';
import {DeviceManagementScreen} from './src/screens/DeviceManagementScreen';
import {PairingScreen} from './src/screens/PairingScreen';
import {ReceiverScreen} from './src/screens/ReceiverScreen';
import {SenderScreen} from './src/screens/SenderScreen';
import {WelcomeScreen} from './src/screens/WelcomeScreen';
import {APP_ROLE} from './src/config';
import {getDiag, installGlobalErrorHandler, logAction, subscribeDiag} from './src/services/diag';
installGlobalErrorHandler();

/**
 * Simple state navigation (see src/navigation/types.ts). No screen starts
 * the microphone or listening on mount — both require explicit taps.
 * A live stream keeps running if the user navigates back to Welcome,
 * where the LIVE status pill and the Android Stop notification remain
 * visible; stopping is always one tap in-app or in the notification.
 */
class ErrorBoundary extends React.Component<
  {children: React.ReactNode},
  {failed: boolean; msg: string}
> {
  state = {failed: false, msg: ''};
  static getDerivedStateFromError(e:any) { return {failed: true, msg: String(e?.message??e)}; }
  componentDidCatch() { /* keep app open with a clear message */ }
  render() {
    if (this.state.failed) {
      return (
        <SafeAreaView style={styles.root}>
          <Text style={styles.liveBadge}>Quiwe</Text>
          <Text style={{color:'#fff'}}>Something went wrong: {this.state.msg}</Text><Text style={{color:'#9ca3af',fontSize:11}}>{getDiag()}</Text>
        </SafeAreaView>
      );
    }
    return this.props.children;
  }
}

export default function App(): React.JSX.Element {
  return (
    <ErrorBoundary>
      <AppInner />
    </ErrorBoundary>
  );
}

function AppInner(): React.JSX.Element {
  const [route, setRoute] = useState<Route>(APP_ROLE==='sender'?{name:'sender'}:APP_ROLE==='receiver'?{name:'receiver'}:{name:'welcome'});
  const {credentials, loading, setCredentials} = useCredentials();
  const snapshot = useSecureMic();
  const [,force]=useState(0);
  useEffect(()=>subscribeDiag(()=>force(x=>x+1)),[]);
  const live = snapshot.status === 'live' || snapshot.status === 'listening';

  return (
    <SafeAreaView style={styles.root}>
      <StatusBar barStyle="light-content" backgroundColor="#07110c" />
      <View style={styles.header}>
        {APP_ROLE==='unlocked' && route.name !== 'welcome' ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => setRoute({name: 'welcome'})}
            style={styles.back}>
            <Text style={styles.backLabel}>‹ Back</Text>
          </Pressable>
        ) : (
          <View style={styles.back} />
        )}
        {live ? (
          <Text style={styles.liveBadge}>
            {snapshot.status === 'live' ? '● MIC LIVE' : '● LISTENING'}
          </Text>
        ) : null}
      </View>

      {loading ? (
        <ActivityIndicator style={styles.spinner} />
      ) : route.name === 'welcome' ? (
        <WelcomeScreen navigate={setRoute} />
      ) : route.name === 'pairing' ? (
        <PairingScreen navigate={setRoute} />
      ) : route.name === 'sender' ? (
        <SenderScreen credentials={credentials} onCredentials={setCredentials} />
      ) : route.name === 'receiver' ? (
        <ReceiverScreen
          credentials={credentials}
          onCredentials={setCredentials}
          initialCode={route.initialCode}
        />
      ) : (
        <DeviceManagementScreen
          credentials={credentials}
          onCredentials={setCredentials}
        />
      )}
      {APP_ROLE === 'unlocked' ? <Text style={styles.diag}>{getDiag()}</Text> : null}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: {flex: 1, backgroundColor: '#07110c'},
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingTop: 8,
    minHeight: 40,
  },
  back: {minWidth: 70, paddingVertical: 6},
  backLabel: {fontSize: 16, color: '#22c55e', fontWeight: '600'},
  liveBadge: {fontSize: 14, fontWeight: '800', color: '#ef4444'},
  spinner: {marginTop: 40},
  diag:{color:'#6b7280',fontSize:10,paddingHorizontal:12,paddingVertical:4},
});
