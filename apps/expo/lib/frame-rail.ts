import { createContext, useContext } from 'react';
// AppFrame provides whether it draws its nav rail; kept out of app-frame.tsx so sheets never pull in expo-router.
export const FrameRailContext = createContext(false);
export function useFrameRail(): boolean { return useContext(FrameRailContext); }
