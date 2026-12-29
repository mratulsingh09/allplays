import { expect, it } from 'vitest';
import cases from '../../../../../tests/fixtures/player-stat-visibility.json';
import { PLAYER_STAT_CONFIG_ERROR, validatePlayerStatConfig } from './legacyStatConfig';

it('exposes the shared settings message', () => {
  expect(PLAYER_STAT_CONFIG_ERROR).toBe('Check the stat configuration before saving.');
});

for (const [name, { config, valid }] of Object.entries(cases)) {
  it(`checks ${name} without changing the service input`, () => {
    const before = JSON.stringify(config);
    const result: boolean = validatePlayerStatConfig(config);
    expect(result).toBe(valid);
    expect(JSON.stringify(config)).toBe(before);
  });
}
