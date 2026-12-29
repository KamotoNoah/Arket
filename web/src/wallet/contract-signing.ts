import {contractSigner,identityDescriptor,type Contract,type Wallet} from "@arkade-os/sdk";
import {TradeValidationError,hex} from "../protocol";
import {ownedLocator,type OwnedType} from "./sale-coin";

// The SDK's index-zero contract can omit metadata. Even its baseline signer
// must match the key in this particular contract.
export async function walletContractSigner(wallet:Wallet,contract:Contract & {type:OwnedType}){
  const descriptor=contract.metadata?.signingDescriptor??await identityDescriptor(wallet.identity);
  if(typeof descriptor!=="string")throw new TradeValidationError("Missing wallet input signing details.");
  const signer=await contractSigner(wallet,descriptor);
  const {owner,sale}=ownedLocator(contract);
  if(hex(await signer.xOnlyPublicKey())!==owner||sale&&hex(sale.pkScript)!==contract.script)
    throw new TradeValidationError("The signer differs from its wallet contract.");
  return signer;
}
