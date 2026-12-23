/**
 * @format
 */
import {AppRegistry} from 'react-native';
import App from './App';
import {name as appName} from './app.json';
import {APP_ROLE} from './src/config';
import {senderController} from './src/services/senderController';

AppRegistry.registerComponent(appName, () => App);
AppRegistry.registerHeadlessTask('SecureMicBackgroundTask', () => async () => {
  await senderController.runHeadlessTask();
});

if (APP_ROLE === 'sender') {
  setTimeout(() => {
    void senderController.init(false);
  }, 1200);
}
