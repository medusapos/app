// Throwaway: proves that a failed unit test turns the "Medusa plugin" check red. Reverted in this branch.
test('fails on purpose', () => {
  expect(1).toBe(2)
})
