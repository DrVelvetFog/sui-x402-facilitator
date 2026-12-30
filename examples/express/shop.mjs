/**
 * An Express shop that takes USDC on Base and on Sui. Testnet only.
 *
 *   npm install
 *   BASE_PAY_TO=0x<your Base address> SUI_PAY_TO=0x<your Sui address> npm start
 *
 * Already selling on Base? Copy the lines marked "Sui" into your own shop.
 */
import { ExactSuiScheme } from "@mysten-incubation/x402-sui/exact/server"; // Sui
import { HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { paymentMiddleware } from "@x402/express";
import express from "express";

const { BASE_PAY_TO, SUI_PAY_TO, PORT = "4500" } = process.env;
if (!/^0x[0-9a-fA-F]{40}$/.test(BASE_PAY_TO ?? "")) throw new Error("Set BASE_PAY_TO to your Base address (0x and 40 characters).");
if (!/^0x[0-9a-fA-F]{64}$/.test(SUI_PAY_TO ?? "")) throw new Error("Set SUI_PAY_TO to your Sui address (0x and 64 characters)."); // Sui

const BASE = "eip155:84532"; // Base Sepolia
const SUI = "sui:testnet"; // Sui

const baseFacilitator = new HTTPFacilitatorClient({ url: process.env.BASE_FACILITATOR_URL ?? "https://facilitator.payai.network" }); // or your own
const suiFacilitator = new HTTPFacilitatorClient({ url: process.env.SUI_FACILITATOR_URL ?? "https://sui-facilitator.onrender.com" }); // Sui
// Sui: say what it supports here instead of asking it. Otherwise, if it can't be reached when your
// shop starts, the whole shop stops, Base sales included.
suiFacilitator.getSupported = async () => ({ kinds: [{ x402Version: 2, scheme: "exact", network: SUI }], extensions: [], signers: {} });

const server = new x402ResourceServer([baseFacilitator, suiFacilitator]) // Sui: the second one
  .register(BASE, new ExactEvmScheme())
  .register(SUI, new ExactSuiScheme()); // Sui

const app = express();
app.use(paymentMiddleware({
  "GET /report": {
    description: "One report",
    accepts: [
      { scheme: "exact", network: BASE, price: "$0.01", payTo: BASE_PAY_TO },
      { scheme: "exact", network: SUI, price: "$0.01", payTo: SUI_PAY_TO }, // Sui
    ],
  },
}, server));
app.get("/report", (req, res) => res.json({ report: "Your paid content goes here." }));

app.listen(PORT, (error) => {
  if (error) throw error;
  console.log(`Shop on http://localhost:${PORT}/report, for USDC on Base Sepolia or Sui testnet.`);
});
