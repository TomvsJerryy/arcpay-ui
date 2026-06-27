export const ARC_TESTNET={id:5042002,name:"Arc Testnet",nativeCurrency:{name:"USD Coin",symbol:"USDC",decimals:18},rpcUrls:{default:{http:["https://rpc.testnet.arc.network/"]}},blockExplorers:{default:{name:"ArcScan",url:"https://testnet.arcscan.app"}}};
export const CONTRACTS={PAYMENT_ROUTER:"0xc3ADE2D278DdcA8Afbf121bCAe965cA846f30303",AGENT_LIMITER:"0x9af9FDD4A6f6F6ec315ab38aee62d665c8e498f9",USDC:"0x3600000000000000000000000000000000000000",EURC:"0x89B50855Aa3bE2F677cD6303Cec089B5F319D72a"};
export const ROUTER_ABI=[{type:"function",name:"registerMerchant",inputs:[{name:"name",type:"string"},{name:"preferredToken",type:"address"}],outputs:[{name:"merchantId",type:"bytes32"}],stateMutability:"nonpayable"},{type:"function",name:"createInvoice",inputs:[{name:"merchantId",type:"bytes32"},{name:"token",type:"address"},{name:"amount",type:"uint256"},{name:"ttlSeconds",type:"uint256"}],outputs:[{name:"invoiceId",type:"uint256"}],stateMutability:"nonpayable"},{type:"function",name:"payInvoice",inputs:[{name:"invoiceId",type:"uint256"},{name:"memoHash",type:"bytes32"}],stateMutability:"nonpayable"},{type:"function",name:"pay",inputs:[{name:"merchantId",type:"bytes32"},{name:"token",type:"address"},{name:"amount",type:"uint256"},{name:"memoHash",type:"bytes32"}],stateMutability:"nonpayable"},{type:"function",name:"quoteNet",inputs:[{name:"grossAmount",type:"uint256"}],outputs:[{name:"net",type:"uint256"},{name:"fee",type:"uint256"}],stateMutability:"view"}];
export const ERC20_ABI=[{type:"function",name:"approve",inputs:[{name:"spender",type:"address"},{name:"amount",type:"uint256"}],stateMutability:"nonpayable"},{type:"function",name:"transfer",inputs:[{name:"to",type:"address"},{name:"amount",type:"uint256"}],outputs:[{name:"",type:"bool"}],stateMutability:"nonpayable"},{type:"function",name:"balanceOf",inputs:[{name:"account",type:"address"}],outputs:[{name:"",type:"uint256"}],stateMutability:"view"},{type:"function",name:"allowance",inputs:[{name:"owner",type:"address"},{name:"spender",type:"address"}],outputs:[{name:"",type:"uint256"}],stateMutability:"view"}];
export async function connectWallet(){
  if(!window.ethereum)throw new Error("Không tìm thấy ví! Hãy cài MetaMask.");
  const accounts=await window.ethereum.request({method:"eth_requestAccounts"});
  const address=accounts[0];
  const chainIdHex="0x"+ARC_TESTNET.id.toString(16);
  try{await window.ethereum.request({method:"wallet_switchEthereumChain",params:[{chainId:chainIdHex}]});}
  catch(e){if(e.code===4902){await window.ethereum.request({method:"wallet_addEthereumChain",params:[{chainId:chainIdHex,chainName:"Arc Testnet",nativeCurrency:{name:"USD Coin",symbol:"USDC",decimals:18},rpcUrls:["https://rpc.testnet.arc.network/"],blockExplorerUrls:["https://testnet.arcscan.app"]}]});}else throw e;}
  return address;
}
export async function getClients(){
  const{createWalletClient,createPublicClient,custom,http}=await import("viem");
  const walletClient=createWalletClient({chain:ARC_TESTNET,transport:custom(window.ethereum)});
  const publicClient=createPublicClient({chain:ARC_TESTNET,transport:http("https://rpc.testnet.arc.network/")});
  return{walletClient,publicClient};
}
export async function getBalance(address){
  const{publicClient}=await getClients();
  const{formatUnits}=await import("viem");
  const raw=await publicClient.readContract({address:CONTRACTS.USDC,abi:ERC20_ABI,functionName:"balanceOf",args:[address]});
  return formatUnits(raw,6);
}
export async function payInvoiceOnChain(invoiceId,amount,account){
  const{walletClient,publicClient}=await getClients();
  const{keccak256,toHex}=await import("viem");
  const approveTx=await walletClient.writeContract({address:CONTRACTS.USDC,abi:ERC20_ABI,functionName:"approve",args:[CONTRACTS.PAYMENT_ROUTER,BigInt(amount)],account});
  await publicClient.waitForTransactionReceipt({hash:approveTx});
  const payTx=await walletClient.writeContract({address:CONTRACTS.PAYMENT_ROUTER,abi:ROUTER_ABI,functionName:"payInvoice",args:[BigInt(invoiceId),keccak256(toHex("arcpay"))],account});
  const receipt=await publicClient.waitForTransactionReceipt({hash:payTx});
  return{txHash:payTx,receipt};
}
export async function registerMerchantOnChain(name,tokenAddress,account){
  const{walletClient,publicClient}=await getClients();
  const tx=await walletClient.writeContract({address:CONTRACTS.PAYMENT_ROUTER,abi:ROUTER_ABI,functionName:"registerMerchant",args:[name,tokenAddress],account});
  const receipt=await publicClient.waitForTransactionReceipt({hash:tx});
  const merchantId=receipt.logs[0]?.topics[1];
  return{txHash:tx,merchantId};
}