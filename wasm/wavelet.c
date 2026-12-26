/* 
 * Wavelet sharpen GIMP plugin
 * 
 * wavelet.c
 * Copyright 2008 by Marco Rossini
 * 
 * This program is free software; you can redistribute it and/or modify
 * it under the terms of the GNU General Public License version 2+
 * as published by the Free Software Foundation.
 */

#include <stdlib.h>
#include <stdio.h>
#include <math.h>

#define MAX2(x,y) ((x) > (y) ? (x) : (y))


/* code copied from UFRaw (which originates from dcraw) */
void
hat_transform (float *temp, float *base, int st, int size, int sc)
{
  int i;
  for (i = 0; i < sc; i++)
    temp[i] = 2 * base[st * i] + base[st * (sc - i)] + base[st * (i + sc)];
  for (; i + sc < size; i++)
    temp[i] = 2 * base[st * i] + base[st * (i - sc)] + base[st * (i + sc)];
  for (; i < size; i++)
    temp[i] = 2 * base[st * i] + base[st * (i - sc)]
      + base[st * (2 * size - 2 - (i + sc))];
}

/* Per-band sharpening.
 *
 * `gains[lev]` multiplies that band's detail plane; 1.0 leaves it untouched and
 * all five at 1.0 reconstructs the input exactly. `floors[lev]` is a soft
 * threshold applied BEFORE the gain, in multiples of that band's own standard
 * deviation. The floor is the one per-band control a gain cannot imitate: a
 * gain scales noise and real structure by the same factor, shrinking the small
 * coefficients first separates them.
 */
void
wavelet_bands (float *imageData, unsigned int width, unsigned int height,
	       float *gains, float *floors)
{
  float *fimg[3]; // For original, high-pass, and low-pass images
  float *temp, amt, thr, maxv, cut;
  unsigned int i, lev, lpass, hpass, size, col, row, maskCount;
  unsigned char *mask;

  size = width * height;

  for (i = 0; i < 3; i++) {
	fimg[i] = (float *)malloc(size * sizeof(float));
	if (fimg[i] == NULL) {
	  return;
	}
  }

  /* The floors are expressed in multiples of a band's sigma, and on a planetary
     frame most of the picture is empty sky. Measuring sigma over the whole
     frame would dilute it with background and make the floor far weaker than
     the number on screen says. Measure on the object instead. */
  mask = (unsigned char *) malloc (size);
  maskCount = 0;
  if (mask)
    {
      maxv = 0.0f;
      for (i = 0; i < size; i++)
	if (imageData[i] > maxv)
	  maxv = imageData[i];
      cut = maxv * 0.12f;
      for (i = 0; i < size; i++)
	{
	  mask[i] = imageData[i] > cut ? 1 : 0;
	  maskCount += mask[i];
	}
      /* Caught almost nothing: a dark or oddly scaled frame. Measuring
         everything is a better guess than measuring a handful of pixels. */
      if (maskCount < size / 20)
	{
	  free (mask);
	  mask = NULL;
	}
    }

  for (i = 0; i < size; i++) {
	fimg[0][i] = imageData[i];
  }

  temp = (float *) malloc (MAX2 (width, height) * sizeof (float));

  hpass = 0;
  for (lev = 0; lev < 5; lev++)
    {
      lpass = ((lev & 1) + 1);
      for (row = 0; row < height; row++)
	{
	  hat_transform (temp, fimg[hpass] + row * width, 1, width, 1 << lev);
	  for (col = 0; col < width; col++)
	    {
	      fimg[lpass][row * width + col] = temp[col] * 0.25;
	    }
	}
      for (col = 0; col < width; col++)
	{
	  hat_transform (temp, fimg[lpass] + col, width, height, 1 << lev);
	  for (row = 0; row < height; row++)
	    {
	      fimg[lpass][row * width + col] = temp[row] * 0.25;
	    }
	}

      /* fimg[hpass] becomes this band's detail plane. */
      for (i = 0; i < size; i++)
	fimg[hpass][i] -= fimg[lpass][i];

      thr = 0.0f;
      if (floors[lev] > 0.0f)
	{
	  double acc = 0.0;
	  unsigned int n = 0;
	  for (i = 0; i < size; i++)
	    if (!mask || mask[i])
	      {
		acc += (double) fimg[hpass][i] * (double) fimg[hpass][i];
		n++;
	      }
	  if (n)
	    thr = floors[lev] * (float) sqrt (acc / (double) n);
	}

      amt = gains[lev];
      for (i = 0; i < size; i++)
	{
	  float v = fimg[hpass][i];
	  if (thr > 0.0f)
	    v = v > thr ? v - thr : (v < -thr ? v + thr : 0.0f);
	  fimg[hpass][i] = v * amt;

	  if (hpass)
	    fimg[0][i] += fimg[hpass][i];
	}
      hpass = lpass;
    }

  for (i = 0; i < size; i++)
    fimg[0][i] = fimg[0][i] + fimg[lpass][i];

  for (i = 0; i < size; i++) {
    imageData[i] = fimg[0][i];
  }

  for (i = 0; i < 3; i++) {
    free (fimg[i]);
  }

  if (mask)
    free (mask);
  free (temp);
}

/* Legacy entry point. The old UI's two numbers describe a Gaussian bump over
 * the level index, so it is exactly one of the curves wavelet_bands can take.
 * Kept so saved settings and any other caller behave identically.
 */
void
wavelet_sharpen (float *imageData, unsigned int width,
		 unsigned int height, double amount, double radius)
{
  float gains[5], floors[5];
  int k;
  double d;

  for (k = 0; k < 5; k++)
    {
      d = (double) k - radius;
      gains[k] = (float) (amount * exp (-d * d / 1.5) + 1.0);
      floors[k] = 0.0f;
    }

  wavelet_bands (imageData, width, height, gains, floors);
}
