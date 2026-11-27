/// <reference lib="webworker" />
// Decodes sim tiles off the main thread (see workerDecoder in sim-tiles.ts).
import { answerDecode, type DecodeRequest } from './sim-tile-decode';

const scope = self as unknown as DedicatedWorkerGlobalScope;
scope.onmessage = (e: MessageEvent<DecodeRequest>) => {
  const { reply, transfer } = answerDecode(e.data);
  scope.postMessage(reply, transfer);
};
