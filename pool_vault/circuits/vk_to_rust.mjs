// Converts a snarkjs verification_key.json into groth16-solana's Groth16Verifyingkey Rust constant.
import { readFileSync, writeFileSync } from "fs";

const [, , inPath, outPath] = process.argv;
if (!inPath) {
  console.error("usage: node vk_to_rust.mjs <verification_key.json> [out.rs]");
  process.exit(1);
}
const vk = JSON.parse(readFileSync(inPath, "utf8"));

const be = (x) =>
  BigInt(x).toString(16).padStart(64, "0").match(/../g).map((h) => parseInt(h, 16)).join(",") + ",";
const g1 = (p, indent) => [be(p[0]), be(p[1])].map((row) => indent + row);
const g2 = (p, indent) => [be(p[0][1]), be(p[0][0]), be(p[1][1]), be(p[1][0])].map((row) => indent + row);
const block = (name, rows) => `\t${name}: [\n${rows.join("\n")}\n\t],\n`;

let out = "use groth16_solana::groth16::Groth16Verifyingkey;\n\n";
out += "pub const VERIFYINGKEY: Groth16Verifyingkey =  Groth16Verifyingkey {\n";
out += `\tnr_pubinputs: ${vk.IC.length},\n\n`;
out += block("vk_alpha_g1", g1(vk.vk_alpha_1, "\t\t")) + "\n";
out += block("vk_beta_g2", g2(vk.vk_beta_2, "\t\t")) + "\n";
out += block("vk_gamme_g2", g2(vk.vk_gamma_2, "\t\t")) + "\n";
out += block("vk_delta_g2", g2(vk.vk_delta_2, "\t\t")) + "\n";
out += "\tvk_ic: &[\n" + vk.IC.map((p) => `\t\t[\n${g1(p, "\t\t\t").join("\n")}\n\t\t],`).join("\n") + "\n\t]\n};\n";

if (outPath) writeFileSync(outPath, out);
else process.stdout.write(out);
