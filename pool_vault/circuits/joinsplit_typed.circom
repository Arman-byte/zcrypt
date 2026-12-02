pragma circom 2.0.0;

include "../node_modules/circomlib/circuits/poseidon.circom";
include "../node_modules/circomlib/circuits/mux1.circom";
include "../node_modules/circomlib/circuits/bitify.circom";
include "../node_modules/circomlib/circuits/comparators.circom";

// A note's owner.
template Keypair() {
    signal input privateKey;
    signal output publicKey;

    component hasher = Poseidon(1);
    hasher.inputs[0] <== privateKey;
    publicKey <== hasher.out;
}

// Binds a spend to one note at one position in the tree.
template SpendAuth() {
    signal input privateKey;
    signal input commitment;
    signal input merklePath;
    signal output out;

    component hasher = Poseidon(3);
    hasher.inputs[0] <== privateKey;
    hasher.inputs[1] <== commitment;
    hasher.inputs[2] <== merklePath;
    out <== hasher.out;
}

template MerkleProof(levels) {
    signal input leaf;
    signal input pathElements[levels];
    // The leaf's index, as one field element.
    signal input pathIndices;
    signal output root;

    component indexBits = Num2Bits(levels);
    indexBits.in <== pathIndices;

    component selectors[levels];
    component hashers[levels];
    signal computedHash[levels + 1];
    computedHash[0] <== leaf;

    for (var i = 0; i < levels; i++) {
        selectors[i] = MultiMux1(2);
        selectors[i].c[0][0] <== computedHash[i];
        selectors[i].c[0][1] <== pathElements[i];
        selectors[i].c[1][0] <== pathElements[i];
        selectors[i].c[1][1] <== computedHash[i];
        selectors[i].s <== indexBits.out[i];

        hashers[i] = Poseidon(2);
        hashers[i].inputs[0] <== selectors[i].out[0];
        hashers[i].inputs[1] <== selectors[i].out[1];
        computedHash[i + 1] <== hashers[i].out;
    }

    root <== computedHash[levels];
}

template JoinSplit(levels, nIns, nOuts, amountBits, rateBits, rateScale) {
    signal input root;
    // What the inputs are and what the outputs become.
    signal input inType;
    signal input outType;
    // Outputs per unit of input, scaled by `rateScale`.
    signal input rate;
    signal input publicAmount;
    signal input extDataHash;
    signal input inputNullifier[nIns];
    signal input outputCommitment[nOuts];

    signal input inAmount[nIns];
    signal input inPrivateKey[nIns];
    signal input inBlinding[nIns];
    signal input inPathIndices[nIns];
    signal input inPathElements[nIns][levels];

    signal input outAmount[nOuts];
    signal input outPubkey[nOuts];
    signal input outBlinding[nOuts];

    component inKeypair[nIns];
    component inCommitment[nIns];
    component inAuth[nIns];
    component inNullifier[nIns];
    component inTree[nIns];
    component inRootCheck[nIns];
    component inRange[nIns];

    var sumIns = 0;

    for (var i = 0; i < nIns; i++) {
        inKeypair[i] = Keypair();
        inKeypair[i].privateKey <== inPrivateKey[i];

        inCommitment[i] = Poseidon(4);
        inCommitment[i].inputs[0] <== inAmount[i];
        inCommitment[i].inputs[1] <== inKeypair[i].publicKey;
        inCommitment[i].inputs[2] <== inBlinding[i];
        // Every input is of the declared type.
        inCommitment[i].inputs[3] <== inType;

        inAuth[i] = SpendAuth();
        inAuth[i].privateKey <== inPrivateKey[i];
        inAuth[i].commitment <== inCommitment[i].out;
        inAuth[i].merklePath <== inPathIndices[i];

        inNullifier[i] = Poseidon(3);
        inNullifier[i].inputs[0] <== inCommitment[i].out;
        inNullifier[i].inputs[1] <== inPathIndices[i];
        inNullifier[i].inputs[2] <== inAuth[i].out;
        inNullifier[i].out === inputNullifier[i];

        inTree[i] = MerkleProof(levels);
        inTree[i].leaf <== inCommitment[i].out;
        inTree[i].pathIndices <== inPathIndices[i];
        for (var j = 0; j < levels; j++) {
            inTree[i].pathElements[j] <== inPathElements[i][j];
        }

        // An amount of zero is the "unused input" slot — a spend of one note still has to fill both.
        inRootCheck[i] = ForceEqualIfEnabled();
        inRootCheck[i].in[0] <== root;
        inRootCheck[i].in[1] <== inTree[i].root;
        inRootCheck[i].enabled <== inAmount[i];

        inRange[i] = Num2Bits(amountBits);
        inRange[i].in <== inAmount[i];

        sumIns += inAmount[i];
    }

    component outCommitment[nOuts];
    component outRange[nOuts];
    var sumOuts = 0;

    for (var i = 0; i < nOuts; i++) {
        outRange[i] = Num2Bits(amountBits);
        outRange[i].in <== outAmount[i];

        outCommitment[i] = Poseidon(4);
        outCommitment[i].inputs[0] <== outAmount[i];
        outCommitment[i].inputs[1] <== outPubkey[i];
        outCommitment[i].inputs[2] <== outBlinding[i];
        outCommitment[i].inputs[3] <== outType;
        outCommitment[i].out === outputCommitment[i];

        sumOuts += outAmount[i];
    }

    component sameNullifier[nIns * (nIns - 1) \ 2];
    var seen = 0;
    for (var i = 0; i < nIns - 1; i++) {
        for (var j = i + 1; j < nIns; j++) {
            sameNullifier[seen] = IsEqual();
            sameNullifier[seen].in[0] <== inputNullifier[i];
            sameNullifier[seen].in[1] <== inputNullifier[j];
            sameNullifier[seen].out === 0;
            seen++;
        }
    }

    component sameType = IsEqual();
    sameType.in[0] <== inType;
    sameType.in[1] <== outType;
    signal same;
    same <== sameType.out;

    // A conversion may not also cross the pool's boundary.
    publicAmount * (1 - same) === 0;

    (rate - rateScale) * same === 0;

    signal input remainder;
    component remainderFits = LessThan(rateBits + 1);
    remainderFits.in[0] <== remainder;
    remainderFits.in[1] <== rateScale;
    remainderFits.out === 1;
    remainder * same === 0;

    signal left;
    left <== (sumIns + publicAmount) * rate;
    signal right;
    right <== sumOuts * rateScale + remainder;
    left === right;

    component rateRange = Num2Bits(rateBits);
    rateRange.in <== rate;
    component rateNonZero = IsZero();
    rateNonZero.in <== rate;
    rateNonZero.out === 0;

    signal extDataSquare;
    extDataSquare <== extDataHash * extDataHash;

    signal input amountDigest;
    signal input digestSalt;
    component digest = Poseidon(3);
    digest.inputs[0] <== sumIns;
    digest.inputs[1] <== sumOuts;
    digest.inputs[2] <== digestSalt;
    (digest.out - amountDigest) * (1 - same) === 0;
    amountDigest * same === 0;
}

component main {public [root, publicAmount, extDataHash, inType, outType, rate, inputNullifier, outputCommitment, amountDigest]} =
    JoinSplit(32, 2, 2, 64, 64, 1000000000000);
