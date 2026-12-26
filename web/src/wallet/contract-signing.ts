import {contractSigner,identityDescriptor,walletContractKey,type Contract,type Wallet,type WalletContractType} from "@arkade-os/sdk";
import {TradeValidationError,hex} from "../protocol";

// The SDK's index-zero contract can omit metadata. Even its baseline signer
// must match the key in this particular contract.
export async function walletContractSigner(wallet:Wallet,contract:Contract & {type:WalletContractType}){
  const descriptor=contract.metadata?.signingDescriptor??await identityDescriptor(wallet.identity);
  if(typeof descriptor!=="string")throw new TradeValidationError("Missing wallet input signing details.");
  const signer=await contractSigner(wallet,descriptor);
  if(hex(await signer.xOnlyPublicKey())!==walletContractKey(contract))
    throw new TradeValidationError("The signer differs from its wallet contract.");
  return signer;
}
