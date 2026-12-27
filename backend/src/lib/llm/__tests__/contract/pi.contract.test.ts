import { defineContractSuite } from "./cases";
import { makePiDriver } from "./piDriver";

defineContractSuite("Pi", makePiDriver);
