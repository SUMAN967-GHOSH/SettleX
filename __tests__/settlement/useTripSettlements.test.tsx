/** @jest-environment jsdom */

import React from "react";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import TripDetailPage from "@/app/trips/[id]/page";
import { useTripSettlements } from "@/hooks/useTripSettlements";
import {
  fetchTripSettlements,
  type FetchTripSettlementsResult,
} from "@/lib/settlement/tripSettlements";
import type { Expense, Member } from "@/types/expense";
import type { Trip, TripSettlement } from "@/types/trip";

jest.mock("next/link", () => ({
  __esModule: true,
  default: ({
    children,
    href,
    onClick,
    ...props
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & {
    children: React.ReactNode;
    href: string;
  }) => (
    <a href={href} onClick={onClick} {...props}>
      {children}
    </a>
  ),
}));

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "trip-1" }),
}));

jest.mock("framer-motion", () => {
  const strip = ({
    children,
    layout,
    initial,
    animate,
    exit,
    transition,
    ...props
  }: React.HTMLAttributes<HTMLDivElement> & Record<string, unknown>) => (
    <div {...props}>{children}</div>
  );
  return {
    motion: { div: strip },
    AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  };
});

jest.mock("@/components/auth/AuthGuard", () => ({
  AuthGuard: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

jest.mock("@/components/wallet/ConnectWalletButton", () => ({
  ConnectWalletButton: () => <button type="button">Connect Wallet</button>,
}));

jest.mock("@/components/ui/Modal", () => ({
  Modal: () => null,
}));

jest.mock("@/components/expenses/ExpenseForm", () => ({
  ExpenseForm: () => null,
}));

jest.mock("@/components/payment/PaymentStatus", () => ({
  PaymentStatus: () => null,
}));

jest.mock("@/components/payment/QRCodeDisplay", () => ({
  QRToggle: () => null,
}));

jest.mock("@/components/expenses/ReceiptModal", () => ({
  ReceiptModal: () => null,
}));

const ALICE_WALLET = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const BOB_WALLET = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

const alice: Member = { id: "m-alice", name: "Alice", walletAddress: ALICE_WALLET };
const bob: Member = { id: "m-bob", name: "Bob", walletAddress: BOB_WALLET };

const trip: Trip = {
  id: "trip-1",
  name: "Weekend Trip",
  description: "Hotel and food",
  members: [alice, bob],
  expenseIds: ["exp-1"],
  settled: false,
  createdAt: "2026-01-01T00:00:00.000Z",
};

const expense: Expense = {
  id: "exp-1",
  title: "Hotel",
  totalAmount: "10.0000000",
  currency: "XLM",
  splitMode: "equal",
  paidByMemberId: alice.id,
  members: [alice, bob],
  shares: [
    { memberId: alice.id, name: "Alice", walletAddress: ALICE_WALLET, amount: "5.0000000", paid: true },
    { memberId: bob.id, name: "Bob", walletAddress: BOB_WALLET, amount: "5.0000000", paid: false },
  ],
  createdAt: "2026-01-01T00:00:00.000Z",
  settled: false,
};

const recordedSettlement: TripSettlement = {
  id: "s-1",
  tripId: "trip-1",
  fromMemberId: bob.id,
  toMemberId: alice.id,
  fromWallet: BOB_WALLET,
  toWallet: ALICE_WALLET,
  amount: "5.0000000",
  txHash: "a".repeat(64),
  createdAt: "2026-01-01T00:00:00.000Z",
};

jest.mock("@/hooks/useWallet", () => ({
  useWallet: () => ({
    publicKey: BOB_WALLET,
    isNetworkCompatible: true,
    refreshNetwork: jest.fn(async () => "TESTNET"),
    expectedNetwork: "TESTNET",
  }),
}));

jest.mock("@/context/AuthContext", () => ({
  useAuth: () => ({
    user: { id: "u-1", displayName: "Bob" },
  }),
}));

jest.mock("@/components/ui/Toast", () => ({
  useToast: () => ({
    success: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
  }),
}));

jest.mock("@/hooks/useTrip", () => ({
  useTrip: () => ({
    getTrip: () => trip,
    settleTrip: jest.fn(async () => {}),
    addExpenseToTrip: jest.fn(),
  }),
}));

jest.mock("@/hooks/useExpense", () => ({
  useExpense: () => ({
    expenses: [expense],
    addExpense: jest.fn(),
    markSharePaid: jest.fn(),
  }),
}));

jest.mock("@/hooks/useContractEvents", () => ({
  useContractEvents: () => ({
    events: [],
    latestLedger: 0,
    isLoading: false,
    error: null,
    refresh: jest.fn(async () => {}),
  }),
}));

jest.mock("@/hooks/usePayment", () => ({
  usePayment: () => ({
    payShare: jest.fn(async () => {}),
    reconcileQrPayment: jest.fn(async () => false),
    paymentState: { status: "idle" },
    reset: jest.fn(),
    retryOnChainRecord: jest.fn(async () => {}),
    retryRecording: jest.fn(async () => {}),
    pendingShareIds: [],
  }),
}));

jest.mock("@/lib/settlement/tripSettlements", () => ({
  ...jest.requireActual("@/lib/settlement/tripSettlements"),
  fetchTripSettlements: jest.fn(),
}));

describe("useTripSettlements and TripDetailPage settlement loading (Issue #345)", () => {
  const mockedFetch = jest.mocked(fetchTripSettlements);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("exposes loading and error states and clears error on retry", async () => {
    let resolveFirst!: (value: FetchTripSettlementsResult) => void;
    mockedFetch.mockImplementationOnce(
      () =>
        new Promise<FetchTripSettlementsResult>((resolve) => {
          resolveFirst = resolve;
        }),
    );

    const { result } = renderHook(() => useTripSettlements("trip-1"));
    expect(result.current.isLoading).toBe(true);
    expect(result.current.error).toBeNull();

    await act(async () => {
      resolveFirst({ ok: false, error: "Could not load settlements." });
    });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });
    expect(result.current.error).toBe("Could not load settlements.");
    expect(result.current.settlements).toEqual([]);

    mockedFetch.mockResolvedValueOnce({ ok: true, settlements: [recordedSettlement] });
    await act(async () => {
      await result.current.refresh();
    });

    expect(result.current.isLoading).toBe(false);
    expect(result.current.error).toBeNull();
    expect(result.current.settlements).toEqual([recordedSettlement]);
  });

  it("disables Pay and shows an error with Retry when settlements fail to load", async () => {
    let resolvePending!: (value: FetchTripSettlementsResult) => void;
    mockedFetch.mockImplementationOnce(
      () =>
        new Promise<FetchTripSettlementsResult>((resolve) => {
          resolvePending = resolve;
        }),
    );

    render(<TripDetailPage />);

    // While loading, expanding the expense shows Pay disabled
    fireEvent.click(screen.getByText("Hotel"));
    const expensePayWhileLoading = screen.getByRole("button", { name: /^Pay\b/i });
    expect((expensePayWhileLoading as HTMLButtonElement).disabled).toBe(true);

    // Also disabled on the Settle Up tab while loading
    fireEvent.click(screen.getByRole("button", { name: /Settle Up/i }));
    const settlePayWhileLoading = screen.getByRole("button", { name: /^Pay\b/i });
    expect((settlePayWhileLoading as HTMLButtonElement).disabled).toBe(true);

    // Fail the request
    await act(async () => {
      resolvePending({ ok: false, error: "Unable to reach server." });
    });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Unable to reach server.");
    const retryButton = screen.getByRole("button", { name: /^Retry$/i });

    // Pay stays disabled on failure
    expect((screen.getByRole("button", { name: /^Pay\b/i }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /Expenses/i }));
    fireEvent.click(screen.getByText("Hotel"));
    expect((screen.getByRole("button", { name: /^Pay\b/i }) as HTMLButtonElement).disabled).toBe(true);

    // Retry succeeds with the recorded settlement, clearing the error and settling the trip
    mockedFetch.mockResolvedValueOnce({ ok: true, settlements: [recordedSettlement] });
    await act(async () => {
      fireEvent.click(retryButton);
    });

    await waitFor(() => {
      expect(screen.queryByRole("alert")).toBeNull();
    });
    expect(screen.getByText(/Settled via net transfer/i)).toBeTruthy();
  });
});
