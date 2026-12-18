import { gmailSendPace } from '@widebed/nodes';

// Tests never wait between Gmail sends or after a "slow down" answer (see packages/nodes/src/nodes/gmail.ts).
gmailSendPace.gapMs = 0;
gmailSendPace.waitsMs = [0, 0, 0, 0];
