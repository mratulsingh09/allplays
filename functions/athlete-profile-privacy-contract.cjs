class AthleteMediaFailure extends Error {}

const isAthleteMediaSegment = value => typeof value === 'string' && value.length > 0 && value.length <= 128 &&
  value.isWellFormed() && value === value.trim() && !/[\\/%?#\s\x00-\x1f\x7f]|^\.{1,2}$/.test(value);

module.exports = { AthleteMediaFailure, isAthleteMediaSegment };
