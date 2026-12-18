import * as fs from "fs";
import * as path from "path";
import { Address, nativeToScVal, Operation, SorobanDataBuilder, Transaction, xdr } from "@stellar/stellar-sdk";

const simulateTransactionMock = jest.fn();

jest.mock("@/lib/stellar/soroban", () => ({
  sorobanServer: {
    simulateTransaction: (...args: unknown[]) => simulateTransactionMock(...args),
    sendTransaction: jest.fn(),
    getTransaction: jest.fn(),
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

import {
  checkIsPaid,
  decodeTxHash,
  getContractPayments,
  recordPaymentOnChain,
  txHashToBytes,
} from "@/lib/stellar/contract";
import { fetchTripPaymentHistory } from "@/lib/stellar/events";

const RUST_TYPE_TO_SCVAL: Record<string, string> = {
  String: "scvString",
  Address: "scvAddress",
  i128: "scvI128",
  u32: "scvU32",
  "BytesN<32>": "scvBytes",
};

function parseContractFunctionParams(source: string, fnName: string): Array<{ name: string; scValType: string }> {
  const fnRegex = new RegExp(`pub\\s+fn\\s+${fnName}\\s*\\(([\\s\\S]*?)\\)`, "m");
  const match = source.match(fnRegex);
  if (!match) {
    throw new Error(`Could not find pub fn ${fnName} in settlement contract`);
  }

  return match[1]
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !part.startsWith("env:"))
    .map((param) => {
      const colonIdx = param.indexOf(":");
      const name = param.slice(0, colonIdx).trim();
      const rustType = param.slice(colonIdx + 1).trim();
      const scValType = RUST_TYPE_TO_SCVAL[rustType];
      if (!scValType) {
        throw new Error(`Unmapped Rust type "${rustType}" for parameter "${name}"`);
      }
      return { name, scValType };
    });
}

function extractInvokeArgs(tx: Transaction) {
  const op = tx.operations[0] as Operation.InvokeHostFunction;
  const invoke = op.func.invokeContract();
  return {
    functionName: invoke.functionName().toString(),
    args: invoke.args(),
  };
}

describe("Settlement contract spec alignment (Issue #347)", () => {
  const DEBTOR = "GDQNY3PBOJOKYZSRMK2S7LHHGWZIUISD4QORETLMXEWXBI7KFZZMKTL3";
  const CREDITOR = "GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H";
  const TX_HASH = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

  const contractSource = fs.readFileSync(
    path.resolve(process.cwd(), "contract/contracts/settlement/src/lib.rs"),
    "utf8",
  );
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ sequence: "100" }),
    });
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it("matches record_payment client ScVal arguments against the Rust contract spec", async () => {
    let capturedTx: Transaction | null = null;
    simulateTransactionMock.mockImplementationOnce(async (tx: Transaction) => {
      capturedTx = tx;
      // Stop right after capturing simulation args so we don't need wallet signing.
      return { error: "Error(Contract, #2)" };
    });

    await recordPaymentOnChain({
      debtorPublicKey: DEBTOR,
      tripId: "trip-1",
      expenseId: "exp-1",
      creditorPublicKey: CREDITOR,
      amountXlm: "12.5",
      txHash: TX_HASH.toUpperCase(),
    });

    expect(capturedTx).not.toBeNull();
    const { functionName, args } = extractInvokeArgs(capturedTx!);
    expect(functionName).toBe("record_payment");

    const specParams = parseContractFunctionParams(contractSource, "record_payment");
    expect(args).toHaveLength(specParams.length);
    specParams.forEach((param, idx) => {
      expect(args[idx].switch().name).toBe(param.scValType);
    });

    // Verify tx_hash is encoded as exactly 32 raw bytes matching TX_HASH
    const txHashIdx = specParams.findIndex((p) => p.name === "tx_hash");
    expect(txHashIdx).toBe(5);
    const encodedBytes = Buffer.from(args[txHashIdx].bytes());
    expect(encodedBytes).toHaveLength(32);
    expect(encodedBytes.toString("hex")).toBe(TX_HASH);
  });

  it("matches get_payments and is_paid arguments against the Rust contract spec", async () => {
    const captured: Transaction[] = [];
    simulateTransactionMock.mockImplementation(async (tx: Transaction) => {
      captured.push(tx);
      if (captured.length === 1) {
        return {
          transactionData: new SorobanDataBuilder(),
          result: { retval: nativeToScVal({ payments: [] }) },
        };
      }
      return {
        transactionData: new SorobanDataBuilder(),
        result: { retval: xdr.ScVal.scvBool(false) },
      };
    });

    await getContractPayments(DEBTOR, "trip-1");
    await checkIsPaid(DEBTOR, "exp-1", DEBTOR);

    expect(captured).toHaveLength(2);

    const getPaymentsCall = extractInvokeArgs(captured[0]);
    expect(getPaymentsCall.functionName).toBe("get_payments");
    const getPaymentsSpec = parseContractFunctionParams(contractSource, "get_payments");
    expect(getPaymentsCall.args).toHaveLength(getPaymentsSpec.length);
    getPaymentsSpec.forEach((param, idx) => {
      expect(getPaymentsCall.args[idx].switch().name).toBe(param.scValType);
    });

    const isPaidCall = extractInvokeArgs(captured[1]);
    expect(isPaidCall.functionName).toBe("is_paid");
    const isPaidSpec = parseContractFunctionParams(contractSource, "is_paid");
    expect(isPaidCall.args).toHaveLength(isPaidSpec.length);
    isPaidSpec.forEach((param, idx) => {
      expect(isPaidCall.args[idx].switch().name).toBe(param.scValType);
    });
  });

  it("decodes BytesN<32> tx_hash from get_payments and payment history into lowercase hex", async () => {
    expect(contractSource).toMatch(/pub\s+struct\s+PaymentRecord\s*\{[\s\S]*?pub\s+tx_hash:\s*BytesN<32>/);

    const recordScVal = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("attested"), val: xdr.ScVal.scvBool(true) }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("amount"),
        val: nativeToScVal(125_000_000n, { type: "i128" }),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("expense_id"),
        val: nativeToScVal("exp-1", { type: "string" }),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("member"),
        val: new Address(DEBTOR).toScVal(),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("payer"),
        val: new Address(CREDITOR).toScVal(),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("timestamp"),
        val: nativeToScVal(1700000000n, { type: "u64" }),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("tx_hash"),
        val: xdr.ScVal.scvBytes(Buffer.from(TX_HASH, "hex")),
      }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("voided"), val: xdr.ScVal.scvBool(false) }),
    ]);

    const pageScVal = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("next_offset"), val: xdr.ScVal.scvVoid() }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("payments"), val: xdr.ScVal.scvVec([recordScVal]) }),
    ]);

    simulateTransactionMock.mockResolvedValue({
      transactionData: new SorobanDataBuilder(),
      result: { retval: pageScVal },
    });

    const result = await getContractPayments(DEBTOR, "trip-1");
    expect(result.success).toBe(true);
    expect(result.payments).toHaveLength(1);
    expect(result.payments[0].txHash).toBe(TX_HASH);

    const history = await fetchTripPaymentHistory("trip-1", DEBTOR);
    expect(history).toHaveLength(1);
    expect(history[0].txHash).toBe(TX_HASH);
  });

  it("validates 32-byte hex encoding and decoding helpers", async () => {
    const bytes = txHashToBytes(TX_HASH.toUpperCase());
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes).toHaveLength(32);
    expect(decodeTxHash(bytes)).toBe(TX_HASH);
    expect(decodeTxHash(TX_HASH.toUpperCase())).toBe(TX_HASH);
    expect(() => txHashToBytes("not-a-hash")).toThrow(/64-character hexadecimal/i);

    const invalidResult = await recordPaymentOnChain({
      debtorPublicKey: DEBTOR,
      tripId: "trip-1",
      expenseId: "exp-1",
      creditorPublicKey: CREDITOR,
      amountXlm: "10",
      txHash: "abc123",
    });
    expect(invalidResult.success).toBe(false);
    expect(invalidResult.error).toMatch(/64-character hexadecimal/i);
  });
});
