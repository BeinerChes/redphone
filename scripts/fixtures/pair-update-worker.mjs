import { updatePair } from "../../dist/pairs.js";

const [name, key, value] = process.argv.slice(2);
if (name !== undefined && key !== undefined && value !== undefined) {
  updatePair(name, (pair) => {
    pair[key] = value;
  });
}
