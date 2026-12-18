const simulateTransactionMock = jest.fn();
const sendTransactionMock = jest.fn();
const getTransactionMock = jest.fn();

jest.mock("@/lib/stellar/soroban", () => ({
  sorobanServer: {
    simulateTransaction: (...args: unknown[]) => simulateTransactionMock(...args),
    sendTransaction: (...args: unknown[]) => sendTransactionMock(...args),
    getTransaction: (...args: unknown[]) => getTransactionMock(...args),
  },
}));

jest.mock("@/lib/freighter", () => ({
  signXDR: jest.fn(async (transactionXdr: string) => transactionXdr),
}));

jest.mock("@/lib/observability/logger", () => ({
  logWarn: jest.fn(),
  reportError: jest.fn(),
}));

jest.mock("@/lib/utils/constants", () => ({
  ...jest.requireActual("@/lib/utils/constants"),
  CONTRACT_ID: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
  NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
  HORIZON_URL: "https://horizon-testnet.stellar.org",
}));

import { checkIsPaid, getContractPayments, recordPaymentOnChain } from "@/lib/stellar/contract";
import { nativeToScVal, rpc, SorobanDataBuilder, xdr } from "@stellar/stellar-sdk";

function alreadyPaidDiagnostic() {
  return new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: new xdr.ExtensionPoint(0),
      contractId: null,
      type: xdr.ContractEventType.diagnostic(),
      body: new xdr.ContractEventBody(0, new xdr.ContractEventV0({
        topics: [
          nativeToScVal("error", { type: "symbol" }),
          xdr.ScVal.scvError(xdr.ScError.sceContract(2)),
        ],
        data: xdr.ScVal.scvVoid(),
      })),
    }),
  });
}

describe("contract client error handling and unfunded simulation (#211)", () => {
  const DEBTOR = "GDQNY3PBOJOKYZSRMK2S7LHHGWZIUISD4QORETLMXEWXBI7KFZZMKTL3";
  const CREDITOR = "GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H";
  const UNFUNDED_CALLER = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";

  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ sequence: "12345" }),
    });
    simulateTransactionMock.mockResolvedValue({
      _parsed: true,
      transactionData: new SorobanDataBuilder(),
      minResourceFee: "100",
      result: { auth: [], retval: xdr.ScVal.scvVoid() },
    });
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  describe("unfunded simulation reads", () => {
    it("checkIsPaid simulates read without calling Horizon loadAccount", async () => {
      simulateTransactionMock.mockResolvedValueOnce({
        transactionData: new SorobanDataBuilder(),
        result: { retval: xdr.ScVal.scvBool(true) },
      });

      const result = await checkIsPaid(UNFUNDED_CALLER, "exp-123", DEBTOR);

      expect(global.fetch).not.toHaveBeenCalled();
      expect(simulateTransactionMock).toHaveBeenCalled();
      expect(result.success).toBe(true);
      expect(result.paid).toBe(true);
    });

    it("getContractPayments simulates read without calling Horizon loadAccount", async () => {
      simulateTransactionMock.mockResolvedValueOnce({
        transactionData: new SorobanDataBuilder(),
        result: { retval: nativeToScVal({ payments: [] }) },
      });

      const result = await getContractPayments(UNFUNDED_CALLER, "trip-123");

      expect(global.fetch).not.toHaveBeenCalled();
      expect(simulateTransactionMock).toHaveBeenCalled();
      expect(result.success).toBe(true);
      expect(result.payments).toEqual([]);
    });
  });

  describe("recordPaymentOnChain send status handling", () => {
    it("decodes a contract diagnostic when the network rejects submission", async () => {
      sendTransactionMock.mockResolvedValue({
        status: "ERROR",
        diagnosticEvents: [alreadyPaidDiagnostic()],
      });

      const result = await recordPaymentOnChain({
        debtorPublicKey: DEBTOR,
        tripId: "trip-1",
        expenseId: "exp-1",
        creditorPublicKey: CREDITOR,
        amountXlm: "10",
        txHash: "a".repeat(64),
      });

      expect(result).toEqual({
        success: false,
        error: "This expense was already settled on-chain. No double payment needed.",
      });
      expect(getTransactionMock).not.toHaveBeenCalled();
    });

    it("rejects immediately with user-friendly error when sendResult is TRY_AGAIN_LATER", async () => {
      sendTransactionMock.mockResolvedValue({
        status: "TRY_AGAIN_LATER",
      });

      const result = await recordPaymentOnChain({
        debtorPublicKey: DEBTOR,
        tripId: "trip-1",
        expenseId: "exp-1",
        creditorPublicKey: CREDITOR,
        amountXlm: "10",
        txHash: "a".repeat(64),
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe("The network is currently busy. Please try submitting again later.");
      expect(getTransactionMock).not.toHaveBeenCalled();
    });

    it("rejects immediately with user-friendly error when sendResult is DUPLICATE", async () => {
      sendTransactionMock.mockResolvedValue({
        status: "DUPLICATE",
        hash: "b".repeat(64),
      });

      const result = await recordPaymentOnChain({
        debtorPublicKey: DEBTOR,
        tripId: "trip-1",
        expenseId: "exp-1",
        creditorPublicKey: CREDITOR,
        amountXlm: "10",
        txHash: "a".repeat(64),
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe("Transaction is a duplicate and was already submitted.");
      expect(getTransactionMock).not.toHaveBeenCalled();
    });
  });

  describe("recordPaymentOnChain poll failure error decoding", () => {
    beforeEach(() => {
      jest.useFakeTimers();
      sendTransactionMock.mockResolvedValue({
        status: "PENDING",
        hash: "tx-hash-123",
      });
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it("decodes resultXdr to base64 instead of [object Object] when transaction fails on-chain", async () => {
      const mockResultXdr = {
        toXDR: jest.fn().mockReturnValue("BASE64_RESULT_XDR"),
      };

      getTransactionMock.mockResolvedValue({
        status: rpc.Api.GetTransactionStatus.FAILED,
        resultXdr: mockResultXdr,
      });

      const pendingResult = recordPaymentOnChain({
        debtorPublicKey: DEBTOR,
        tripId: "trip-1",
        expenseId: "exp-1",
        creditorPublicKey: CREDITOR,
        amountXlm: "10",
        txHash: "a".repeat(64),
      });
      await jest.advanceTimersByTimeAsync(2500);
      const result = await pendingResult;

      expect(result.success).toBe(false);
      expect(mockResultXdr.toXDR).toHaveBeenCalledWith("base64");
      expect(result.error).toBe("Contract error: BASE64_RESULT_XDR");
    });

    it.each<[string, () => string]>([
      ["raw XDR", () => alreadyPaidDiagnostic().toXDR("base64")],
      ["formatted text", () => "HostError: Error(Contract, #2)"],
    ])("decodes a %s diagnostic when transaction fails on-chain", async (_format, diagnostic) => {
      getTransactionMock.mockResolvedValue({
        status: rpc.Api.GetTransactionStatus.FAILED,
        resultXdr: { toXDR: () => "BASE64_RESULT_XDR" },
        diagnosticEventsXdr: ["invalid XDR", diagnostic()],
      });

      const pendingResult = recordPaymentOnChain({
        debtorPublicKey: DEBTOR,
        tripId: "trip-1",
        expenseId: "exp-1",
        creditorPublicKey: CREDITOR,
        amountXlm: "10",
        txHash: "a".repeat(64),
      });
      await jest.advanceTimersByTimeAsync(2500);
      const result = await pendingResult;

      expect(result.success).toBe(false);
      expect(result.error).toBe("This expense was already settled on-chain. No double payment needed.");
    });
  });
});
