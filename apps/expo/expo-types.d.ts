/// <reference types="expo/types" />
// Lets tsc run on a clean checkout, where the generated expo-env.d.ts is absent.

declare module '*.wav' {
  const assetId: number;
  export default assetId;
}
