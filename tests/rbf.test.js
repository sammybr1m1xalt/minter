const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { Wallet, Transaction } = require("ethers");
const { createRbfMonitor } = require("../dist/rbf.js");
const { parseRpcEndpoints } = require("../dist/rpc-blast.js");

function mockRpc(state) {
  const sent = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const j = JSON.parse(body);
      let result = null;
      if (j.method === "eth_getTransactionByHash") result = { hash: j.params[0], blockNumber: null };
      else if (j.method === "eth_getTransactionCount") result = `0x${state.nonce.toString(16)}`;
      else if (j.method === "eth_getBlockByNumber")
        result = {
          baseFeePerGas: `0x${state.baseFee.toString(16)}`,
          transactions: Array.from({ length: 10 }, (_, i) => ({
            maxPriorityFeePerGas: `0x${(state.tip + BigInt(i) * 10000000n).toString(16)}`,
          })),
        };
      else if (j.method === "eth_getBalance") result = `0x${(10n ** 18n).toString(16)}`;
      else if (j.method === "eth_sendRawTransaction") { sent.push(j.params[0]); result = "0x" + "b".repeat(64); }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, result }));
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ url: `http://127.0.0.1:${server.address().port}`, sent, close: () => server.close() })
    )
  );
}

function ctx(rpc, overrides = {}) {
  const wallet = new Wallet("0x" + "11".repeat(32));
  return {
    walletIndex: 0, address: wallet.address, wallet,
    txHash: "0x" + "a".repeat(64), nonce: 7,
    to: "0x" + "22".repeat(20), data: "0x", value: 0n, gasLimit: 210000,
    maxFeePerGas: 2000000000n, maxPriorityFeePerGas: 100000000n,
    chainId: 1, endpoints: parseRpcEndpoints([rpc.url]), rpcUrls: [rpc.url],
    ...overrides,
  };
}

test("RBF follows the live base fee and bumps the cap", async () => {
  const rpc = await mockRpc({ nonce: 7, baseFee: 2000000000n, tip: 200000000n });
  try {
    const monitor = createRbfMonitor({ enabled: true, triggerMs: 2500 }, ctx(rpc));
    await monitor.onStalled(3000);
    assert.equal(monitor.rounds(), 1);
    const tx = Transaction.from(rpc.sent[0]);
    assert.equal(tx.nonce, 7);
    // last-10 average = 0.245 gwei; cap = max(2.2, 2*2 + 0.245) = 4.245 gwei
    assert.equal(tx.maxPriorityFeePerGas, 245000000n);
    assert.equal(tx.maxFeePerGas, 4245000000n);
  } finally { rpc.close(); }
});

test("RBF does not replace when the nonce was consumed", async () => {
  const rpc = await mockRpc({ nonce: 8, baseFee: 300000000n, tip: 200000000n });
  try {
    const monitor = createRbfMonitor({ enabled: true, triggerMs: 2500 }, ctx(rpc));
    await monitor.onStalled(3000);
    assert.equal(monitor.rounds(), 0);
    assert.equal(rpc.sent.length, 0);
  } finally { rpc.close(); }
});
