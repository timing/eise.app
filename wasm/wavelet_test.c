#include <stdio.h>
#include <stdlib.h>
#include <math.h>
#include <string.h>
#include "wavelet.c"

#define W 96
#define H 96
#define N (W*H)

static unsigned int seed = 12345;
static float rnd(void){ seed = seed*1103515245u + 12345u; return (float)((seed>>16)&0x7fff)/32767.0f; }

static void fill(float *a){
  for (int y=0;y<H;y++) for (int x=0;x<W;x++){
    float dx=(x-W/2.0f)/(W*0.42f), dy=(y-H/2.0f)/(H*0.42f);
    float r2=dx*dx+dy*dy;
    a[y*W+x] = (r2<1.0f ? 0.55f + 0.18f*sinf(y*0.35f) + 0.05f*sinf(x*1.7f) : 0.01f) + (rnd()-0.5f)*0.03f;
  }
}
static float maxdiff(float *a, float *b){ float m=0; for(int i=0;i<N;i++){ float d=fabsf(a[i]-b[i]); if(d>m)m=d; } return m; }

int main(void){
  float *in=malloc(N*4), *a=malloc(N*4), *b=malloc(N*4);
  float g1[5]={1,1,1,1,1}, f0[5]={0,0,0,0,0};
  fill(in);

  memcpy(a,in,N*4); wavelet_bands(a,W,H,g1,f0);
  printf("identity (all gains 1.0, no floor)   max|out-in| = %.3e  %s\n", maxdiff(a,in), maxdiff(a,in)<1e-5?"PASS":"FAIL");

  float bump[5]; for(int k=0;k<5;k++){ double d=k-2.0; bump[k]=(float)(4.0*exp(-d*d/1.5)+1.0); }
  memcpy(a,in,N*4); wavelet_sharpen(a,W,H,4.0,2.0);
  memcpy(b,in,N*4); wavelet_bands(b,W,H,bump,f0);
  printf("legacy == bands(bump)                max|a-b|    = %.3e  %s\n", maxdiff(a,b), maxdiff(a,b)<1e-6?"PASS":"FAIL");

  float fl[5]={1.2f,0,0,0,0};
  memcpy(a,in,N*4); wavelet_bands(a,W,H,g1,fl);
  printf("gain 1.0 + floor 1.2 changes image   max|out-in| = %.3e  %s\n", maxdiff(a,in), maxdiff(a,in)>1e-4?"PASS":"FAIL");

  float g0[5]={0,1,1,1,1};
  memcpy(a,in,N*4); wavelet_bands(a,W,H,g0,f0);
  printf("gain 0 on band 0 removes that scale  max|out-in| = %.3e  %s\n", maxdiff(a,in), maxdiff(a,in)>1e-4?"PASS":"FAIL");

  for(int k=0;k<5;k++){ float gg[5]={1,1,1,1,1}; gg[k]=2.0f; memcpy(a,in,N*4); wavelet_bands(a,W,H,gg,f0);
    printf("  band %d at 2.0x alone            max|out-in| = %.4f\n", k, maxdiff(a,in)); }
  return 0;
}
