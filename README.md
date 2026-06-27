# ⚡ ArcPay

> Stablecoin payment infrastructure for the AI agent economy — built on Arc L1

**Live demo:** https://arcpay-ui.vercel.app

## What is ArcPay?

ArcPay is an on-chain payment router that lets merchants accept USDC payments and AI agents make autonomous payments on Arc L1 with sub-second finality and USDC as native gas.

## Features

- 🏪 Merchant registration with on-chain merchantId
- 📄 Invoice creation with QR code
- ⚡ Direct payments via PaymentRouter
- 👛 USDC/EURC wallet transfers
- 🤖 ERC-8004 AI agent identity
- 📊 Live on-chain stats

## Smart Contracts (Arc Testnet)

| Contract | Address |
|----------|---------|
| PaymentRouter | `0xc3ADE2D278DdcA8Afbf121bCAe965cA846f30303` |
| IdentityRegistry (ERC-8004) | `0x8004A818BFB912233c491871b3d84c89A494BD9e` |
| USDC (Arc native) | `0x3600000000000000000000000000000000000000` |

## Network

- Chain ID: 5042002
- RPC: https://rpc.testnet.arc.network
- Explorer: https://testnet.arcscan.app

## Run locally

```bash
npm install && npm run dev
```

## Tech Stack

React + Vite + ethers.js v6 + MetaMask + Circle Developer Wallets + Vercel
