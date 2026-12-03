function containsLayerResponsibilities(output) {
  const pass = output.includes('layer_responsibilities');
  return { pass, score: pass ? 1 : 0, reason: pass ? 'Output contains layer_responsibilities' : 'Output does not contain layer_responsibilities' };
}

module.exports = { containsLayerResponsibilities };
