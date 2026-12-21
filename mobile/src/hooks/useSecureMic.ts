import {useEffect, useState} from 'react';
import {secureMic, SecureMicSnapshot} from '../services/webrtc';

/** Subscribe a screen to the SecureMic service snapshot. */
export function useSecureMic(): SecureMicSnapshot {
  const [snapshot, setSnapshot] = useState<SecureMicSnapshot>(() =>
    secureMic.getSnapshot(),
  );
  useEffect(() => secureMic.subscribe(setSnapshot), []);
  return snapshot;
}
