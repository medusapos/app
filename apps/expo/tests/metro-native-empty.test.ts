import { describe, expect, it } from 'vitest';
import { NATIVE_EMPTY_MODULES, nativeEmptyModule } from '../metro-native-empty';

describe('nativeEmptyModule', () => {
  it.each(['ios', 'android'])('resolves web-worker to an empty module on %s', (platform) => {
    expect(nativeEmptyModule('web-worker', platform)).toEqual({ type: 'empty' });
  });

  it.each(['web', null])('leaves web-worker to the default resolver on %s', (platform) => {
    expect(nativeEmptyModule('web-worker', platform)).toBeNull();
  });

  it.each(['web-worker/foo', 'web-worker-x', '@x/web-worker', 'rxdb'])(
    'leaves %s to the default resolver on ios',
    (moduleName) => {
      expect(nativeEmptyModule(moduleName, 'ios')).toBeNull();
    },
  );

  it('lists only web-worker', () => {
    expect(NATIVE_EMPTY_MODULES).toEqual(['web-worker']);
  });
});
