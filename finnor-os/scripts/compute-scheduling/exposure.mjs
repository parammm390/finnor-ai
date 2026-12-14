// Exact reference for a bounded synthetic scheduling load. A tie belongs to the first index.
export function tournament(values) {
  const n = 2 ** Math.ceil(Math.log2(values.length));
  const index = new Int32Array(n*2).fill(-1);
  function repair(k) {
    const left = index[2*k], right = index[2*k+1];
    index[k] = right<0 || (left>=0 && values[left]>=values[right]) ? left : right;
  }
  for (let i=0;i<values.length;i++) index[n+i] = i;
  for (let k=n-1;k;k--) repair(k);
  return {
    result: () => [values[index[1]],index[1],100-values[index[1]]],
    update(i,value) {
      values[i] = value;
      for (let k=(n+i)>>1;k;k>>=1) repair(k);
    }
  };
}
