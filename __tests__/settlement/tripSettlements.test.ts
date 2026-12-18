import { fetchTripSettlements } from "@/lib/settlement/tripSettlements";
import { getAuthenticatedClient } from "@/lib/supabase/session";

jest.mock("@/lib/supabase/session", () => ({
  getAuthenticatedClient: jest.fn(),
  requireAuthenticatedClient: jest.fn(),
}));

jest.mock("@/lib/observability/logger", () => ({
  logWarn: jest.fn(),
}));

const WALLET = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

describe("fetchTripSettlements (Issue #345)", () => {
  const mockedGetClient = jest.mocked(getAuthenticatedClient);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("returns an error when there is no authenticated wallet session", async () => {
    mockedGetClient.mockResolvedValueOnce(null);

    const result = await fetchTripSettlements(WALLET, "trip-1");

    expect(result).toEqual({
      ok: false,
      error: "Sign in with your wallet to load trip settlements.",
    });
  });

  it("returns an error when checking the wallet session throws", async () => {
    mockedGetClient.mockRejectedValueOnce(new Error("Cannot reach the SettleX server to sign in."));

    const result = await fetchTripSettlements(WALLET, "trip-1");

    expect(result).toEqual({
      ok: false,
      error: "Cannot reach the SettleX server to sign in.",
    });
  });

  it("returns an error when the Supabase query fails", async () => {
    const order = jest.fn().mockResolvedValueOnce({
      data: null,
      error: { message: "permission denied for table trip_settlements" },
    });
    const eq = jest.fn(() => ({ order }));
    const select = jest.fn(() => ({ eq }));
    mockedGetClient.mockResolvedValueOnce({
      from: jest.fn(() => ({ select })),
    } as never);

    const result = await fetchTripSettlements(WALLET, "trip-1");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.length).toBeGreaterThan(0);
    }
  });

  it("returns settlements on success", async () => {
    const order = jest.fn().mockResolvedValueOnce({
      data: [
        {
          id: "s-1",
          trip_id: "trip-1",
          from_member_id: "m-bob",
          to_member_id: "m-alice",
          from_wallet: WALLET,
          to_wallet: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
          amount: "5.0000000",
          tx_hash: "a".repeat(64),
          created_at: "2026-01-01T00:00:00.000Z",
        },
      ],
      error: null,
    });
    const eq = jest.fn(() => ({ order }));
    const select = jest.fn(() => ({ eq }));
    mockedGetClient.mockResolvedValueOnce({
      from: jest.fn(() => ({ select })),
    } as never);

    const result = await fetchTripSettlements(WALLET, "trip-1");

    expect(result).toEqual({
      ok: true,
      settlements: [
        {
          id: "s-1",
          tripId: "trip-1",
          fromMemberId: "m-bob",
          toMemberId: "m-alice",
          fromWallet: WALLET,
          toWallet: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
          amount: "5.0000000",
          txHash: "a".repeat(64),
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
  });
});
