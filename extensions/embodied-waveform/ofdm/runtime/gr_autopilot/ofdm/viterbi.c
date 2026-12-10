/* Exact hard-decision K=3 traceback; ties choose the smaller predecessor. */
#include <stdlib.h>
#include <stdint.h>
int ofdm_viterbi(const int8_t *raw, int steps, int ng, int8_t *out) {
    int gens[3]={7,5,3}, cost[4]={0,1073741824,1073741824,1073741824};
    uint8_t *trace=malloc((size_t)steps*4);
    if (!trace) return -1;
    for (int t=0;t<steps;t++) {
        int next[4];
        for(int s=0;s<4;s++) {
            int best=1073741824, predecessor=0;
            for(int low=0;low<2;low++) {
                int prev=((s&1)<<1)+low, window=((s>>1)<<2)|prev, c=cost[prev];
                for(int g=0;g<ng;g++) {
                    int r=raw[t*ng+g], expected=__builtin_parity((unsigned)(window&gens[g]));
                    if(r>=0) c+=(r!=expected);
                }
                if(c<best) {best=c;predecessor=prev;}
            }
            next[s]=best;trace[t*4+s]=(uint8_t)predecessor;
        }
        for(int s=0;s<4;s++) cost[s]=next[s];
    }
    int state=0;
    for(int t=steps-1;t>=0;t--) {out[t]=(int8_t)(state>>1);state=trace[t*4+state];}
    free(trace);return 0;
}
