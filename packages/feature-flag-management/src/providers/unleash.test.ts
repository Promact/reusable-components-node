const mockIsEnabled = jest.fn();
const mockStart = jest.fn();
const mockInitialize = jest.fn();

jest.mock('unleash-client', () => ({
  initialize: (...args: unknown[]) => mockInitialize(...args),
}));

import { UnleashFeatureFlagService } from './unleash';

describe('UnleashFeatureFlagService', () => {
  const options = { appName: 'my-app', unleashApi: 'https://unleash.example.com', apiToken: 'token123' };

  beforeEach(() => {
    jest.clearAllMocks();
    mockStart.mockResolvedValue(undefined);
    mockInitialize.mockReturnValue({ isEnabled: mockIsEnabled, start: mockStart });
  });

  it('rejects at construction time when appName is missing', () => {
    expect(() => new UnleashFeatureFlagService({ ...options, appName: '' })).toThrow();
  });

  it('rejects at construction time when unleashApi is missing', () => {
    expect(() => new UnleashFeatureFlagService({ ...options, unleashApi: '' })).toThrow();
  });

  it('rejects at construction time when apiToken is missing', () => {
    expect(() => new UnleashFeatureFlagService({ ...options, apiToken: '' })).toThrow();
  });

  it('sends the Authorization header with no Bearer prefix', () => {
    new UnleashFeatureFlagService(options);
    expect(mockInitialize).toHaveBeenCalledWith(
      expect.objectContaining({ customHeaders: { Authorization: 'token123' } }),
    );
  });

  it('isFeatureEnabled evaluates context-free and returns false (never throws) on failure', async () => {
    mockIsEnabled.mockImplementation(() => {
      throw new Error('boom');
    });
    const service = new UnleashFeatureFlagService(options);
    await expect(service.isFeatureEnabled('some-flag')).resolves.toBe(false);
  });

  it('isFeatureEnabled returns the underlying cached-ruleset result', async () => {
    mockIsEnabled.mockReturnValue(true);
    const service = new UnleashFeatureFlagService(options);
    await expect(service.isFeatureEnabled('some-flag')).resolves.toBe(true);
    expect(mockIsEnabled).toHaveBeenCalledWith('some-flag');
  });

  it('isFeatureForSubscriptionEnabled is a distinct method not on the shared interface, evaluated with a Subscription context', async () => {
    mockIsEnabled.mockReturnValue(true);
    const service = new UnleashFeatureFlagService(options);
    await service.isFeatureForSubscriptionEnabled('sub-flag');

    expect(mockIsEnabled).toHaveBeenCalledWith(
      'sub-flag',
      expect.objectContaining({ properties: expect.objectContaining({ Subscription: 'Basic' }) }),
    );
  });

  it('isFeatureForSubscriptionEnabled returns false (never throws) on failure', async () => {
    mockIsEnabled.mockImplementation(() => {
      throw new Error('boom');
    });
    const service = new UnleashFeatureFlagService(options);
    await expect(service.isFeatureForSubscriptionEnabled('sub-flag')).resolves.toBe(false);
  });

  it.each(['isFeatureEnabled', 'isFeatureForSubscriptionEnabled'] as const)(
    '%s returns false while the first fetch has failed, then the real value once the client recovers',
    async (method) => {
      mockStart.mockRejectedValue(new Error('ECONNREFUSED'));
      mockIsEnabled.mockReturnValue(false);
      const service = new UnleashFeatureFlagService(options);
      await expect(service[method]('some-flag')).resolves.toBe(false);

      mockIsEnabled.mockReturnValue(true);
      await expect(service[method]('some-flag')).resolves.toBe(true);
    },
  );

  it('waits for the first fetch before evaluating, also when a second service shares the client', async () => {
    let finishFirstFetch = () => {};
    mockStart.mockReturnValueOnce(new Promise<void>((resolve) => (finishFirstFetch = resolve)));
    mockIsEnabled.mockReturnValue(true);

    const first = new UnleashFeatureFlagService(options).isFeatureEnabled('some-flag');
    const second = new UnleashFeatureFlagService(options).isFeatureEnabled('some-flag');
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockIsEnabled).not.toHaveBeenCalled();

    finishFirstFetch();
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(mockStart).toHaveBeenCalledTimes(1);
  });
});
