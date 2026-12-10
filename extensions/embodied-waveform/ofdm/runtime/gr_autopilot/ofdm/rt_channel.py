"""Offline Sionna RT 2.x static SISO channels. Snapshots contain no noise settings.

Only generation imports Sionna. Existing NumPy/GNU Radio workers load the same
private, content-addressed snapshot, including signed fractional-delay tap lags.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import json
import math
from pathlib import Path

import numpy as np

from gr_autopilot.ofdm.config import SAMPLE_RATE

SCHEMA = "sionna-rt-static-v1"
MAX_TAPS = 64
GAIN_MODES = ('absolute', 'unit-energy', 'strongest-path')
REFERENCE_POLICY = 'strongest-amplitude-earliest-delay-complex-v1'


def strongest_path_reference(gains, delays):
    """Reference the matching first-arrival CIR; keep earlier weak paths intact."""
    index = min(range(len(gains)), key=lambda i: (-abs(gains[i]), delays[i],
                                                 gains[i].real, gains[i].imag, i))
    gain = complex(gains[index])
    if abs(gain) < np.finfo(float).tiny:
        raise ValueError('strongest RT path is too small to normalize safely')
    factor = 1 / gain
    if not math.isfinite(factor.real) or not math.isfinite(factor.imag):
        raise ValueError('invalid strongest-path normalization factor')
    return {'policy': REFERENCE_POLICY, 'path_index': int(index),
            'delay_s': float(delays[index]), 'gain': [gain.real, gain.imag],
            'factor': [factor.real, factor.imag]}


def canonical(value):
    return json.dumps(value,sort_keys=True,separators=(",",":"),allow_nan=False)


def digest(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def _complex_pairs(values):
    return [[float(v.real),float(v.imag)] for v in values]


def _decode_pairs(value):
    pairs = np.asarray(value,dtype=float)
    if pairs.ndim!=2 or pairs.shape[1]!=2 or not np.all(np.isfinite(pairs)):
        raise ValueError("expected finite real/imaginary pairs")
    return pairs[:,0]+1j*pairs[:,1]


def _position(value):
    array=np.asarray(value,dtype=float)
    if array.shape!=(3,) or not np.all(np.isfinite(array)):
        raise ValueError("TX/RX positions must have three finite coordinates in metres")
    return array.tolist()


def validate_snapshot(value):
    """Validate without importing RT; never accept a different sample rate or taps."""
    expected={'schema','sample_rate_hz','tap_l_min','taps','paths','config',
              'runtime','scene_assets_sha256','conversion','sha256'}
    if not isinstance(value,dict) or set(value)!=expected or value['schema']!=SCHEMA:
        raise ValueError("unsupported static RT snapshot schema")
    payload={k:v for k,v in value.items() if k!='sha256'}
    if digest(payload)!=value['sha256']:
        raise ValueError("RT snapshot digest differs")
    if value['sample_rate_hz']!=SAMPLE_RATE:
        raise ValueError("RT snapshot sample rate differs from OFDM sample rate")
    taps=_decode_pairs(value['taps'])
    l_min=value['tap_l_min']
    if (type(l_min) is not int or not 1<=len(taps)<=MAX_TAPS
            or not 1-len(taps)<=l_min<=0 or np.vdot(taps,taps).real<=0):
        raise ValueError("RT tap support must include zero and contain 1..64 taps")
    paths=value['paths']
    if not isinstance(paths,list) or not paths:
        raise ValueError("RT channel has no valid propagation paths")
    if any(set(p)!={'delay_s','gain','gain_absolute_delay'} for p in paths):
        raise ValueError("invalid RT path fields")
    delays=np.asarray([p['delay_s'] for p in paths],dtype=float)
    gains=_decode_pairs([p['gain'] for p in paths])
    _decode_pairs([p['gain_absolute_delay'] for p in paths])
    if not np.all(np.isfinite(delays)) or np.any(delays<0) or not np.any(np.abs(gains)>0):
        raise ValueError("invalid RT path delays or gains")
    conversion=value['conversion']
    if (conversion.get('normalize_delays') is not True
            or conversion.get('gain_mode') not in GAIN_MODES
            or not math.isclose(conversion['first_arrival_s'],float(delays.min()),abs_tol=1e-15)):
        raise ValueError("unsupported RT conversion convention")
    # Verify that stored taps actually represent the stored complex RT paths.
    relative=(delays-delays.min())*SAMPLE_RATE
    lags=np.arange(l_min,l_min+len(taps))
    reference=np.sinc(lags[:,None]-relative)@gains
    energy=float(np.vdot(reference,reference).real)
    if energy<=0 or not math.isclose(energy,conversion['raw_tap_energy'],rel_tol=5e-5):
        raise ValueError("RT tap energy differs from path synthesis")
    if conversion['gain_mode']=='unit-energy':
        reference/=math.sqrt(energy)
    elif conversion['gain_mode']=='strongest-path':
        expected_reference = strongest_path_reference(gains, delays)
        recorded = conversion.get('path_reference')
        if (not isinstance(recorded, dict) or type(recorded.get('path_index')) is not int
                or recorded != expected_reference):
            raise ValueError('strongest-path reference differs from the original CIR')
        reference /= complex(*expected_reference['gain'])
    if conversion['gain_mode']!='strongest-path' and 'path_reference' in conversion:
        raise ValueError('path reference requires strongest-path gain mode')
    relative_error=np.linalg.norm(taps-reference)/max(np.linalg.norm(reference),1e-300)
    if relative_error>5e-5:
        raise ValueError("RT taps differ from fractional-delay path synthesis")
    version=value['runtime'].get('sionna-rt','')
    if not version.startswith('2.'):
        raise ValueError("snapshot requires Sionna RT 2.x provenance")
    _position(value['config']['tx_position_m'])
    _position(value['config']['rx_position_m'])
    if not isinstance(value['scene_assets_sha256'],str) or len(value['scene_assets_sha256'])!=64:
        raise ValueError("missing RT scene asset identity")
    return value


def scenario_from_snapshot(snapshot,*,noise_power):
    from gr_autopilot.ofdm.phy import ChannelScenario
    value=validate_snapshot(snapshot)
    return ChannelScenario(taps=tuple(_decode_pairs(value['taps'])),noise_power=noise_power,
                           label=SCHEMA,tap_l_min=value['tap_l_min'],
                           rt_snapshot_json=canonical(value))


def load_scenario(path,*,noise_power):
    try:
        return scenario_from_snapshot(json.loads(Path(path).read_text(encoding='utf8')),
                                      noise_power=noise_power)
    except (KeyError,TypeError,IndexError,AttributeError) as exc:
        raise ValueError("invalid static RT snapshot") from exc


def save_snapshot(path,snapshot):
    validate_snapshot(snapshot)
    target=Path(path)
    target.parent.mkdir(parents=True,exist_ok=True)
    # Do not replace a previously generated/used channel by accident.
    with target.open('x',encoding='utf8') as stream:
        stream.write(json.dumps(snapshot,ensure_ascii=False,indent=2,allow_nan=False)+'\n')


def generate_snapshot(*,scene_name='simple_reflector',tx_position=(-25,0.1,50),
                      rx_position=(25,0.1,50),frequency_hz=2.4e9,max_depth=3,
                      samples_per_src=100000,seed=42,tap_padding=6,gain_mode='absolute',
                      rt_backend='cpu'):
    """Trace a built-in scene once, then freeze a single static SISO realization.

    Absolute baseband gains are the default. Normalization is opt-in and recorded.
    Paths retain absolute propagation delays; taps use first-path-aligned delays.
    The 64-tap contract is checked before conversion; no path is silently dropped.
    """
    tx_position=_position(tx_position);rx_position=_position(rx_position)
    if gain_mode not in GAIN_MODES:
        raise ValueError(f"gain_mode must be one of {GAIN_MODES}")
    if rt_backend not in ('cpu','cuda'):
        raise ValueError("rt_backend must be cpu or cuda")
    if not math.isfinite(frequency_hz) or frequency_hz<=0:
        raise ValueError("frequency_hz must be positive and finite")
    for name,v,lower in [('max_depth',max_depth,0),('samples_per_src',samples_per_src,1),
                         ('seed',seed,0),('tap_padding',tap_padding,1)]:
        if type(v) is not int or v<lower:
            raise ValueError(f"invalid {name}")
    if tap_padding>31:
        raise ValueError("tap_padding exceeds the 64-tap channel support")
    version=importlib.metadata.version('sionna-rt')
    if not version.startswith('2.'):
        raise RuntimeError(f"Sionna RT 2.x required; installed sionna-rt={version}")
    import mitsuba as mi
    # Select before importing RT; CUDA availability alone does not imply OptiX
    # is installed (especially in WSL). Never silently switch requested backends.
    mi.set_variant('llvm_ad_mono_polarized' if rt_backend=='cpu' else 'cuda_ad_mono_polarized')
    import sionna.rt as rt
    if not getattr(rt,'__version__','').startswith('2.'):
        raise RuntimeError("imported sionna.rt is not version 2.x; check namespace/environment isolation")
    scene_path=getattr(rt.scene,scene_name,None)
    if not isinstance(scene_path,(str,Path)) or not Path(scene_path).is_file():
        raise ValueError(f"unknown Sionna RT built-in scene: {scene_name}")
    scene=rt.load_scene(scene_path)
    scene.frequency=frequency_hz
    scene.tx_array=rt.PlanarArray(num_rows=1,num_cols=1,pattern='iso',polarization='V',
                                 vertical_spacing=0.5,horizontal_spacing=0.5)
    scene.rx_array=scene.tx_array
    scene.add(rt.Transmitter('ofdm_tx',position=tx_position))
    scene.add(rt.Receiver('ofdm_rx',position=rx_position))
    paths=rt.PathSolver(deterministic=True)(scene=scene,max_depth=max_depth,
        samples_per_src=samples_per_src,seed=seed,los=True,specular_reflection=True,
        diffuse_reflection=False,refraction=False,synthetic_array=True)
    a_absolute,tau=paths.cir(num_time_steps=1,normalize_delays=False,out_type='numpy')
    # RT changes both delays AND the carrier-phase time reference when this
    # option is enabled. Use the matching CIR for taps, and retain both CIRs.
    a,_=paths.cir(num_time_steps=1,normalize_delays=True,out_type='numpy')
    a=np.asarray(a)[0,0,0,0,:,0]
    a_absolute=np.asarray(a_absolute)[0,0,0,0,:,0]
    tau=np.asarray(tau).reshape(-1)
    valid=np.asarray(paths.valid).reshape(-1).astype(bool)
    valid=valid & np.isfinite(tau) & (tau>=0) & np.isfinite(a) & (np.abs(a)>0)
    a=a[valid].astype(np.complex128);tau=tau[valid].astype(np.float64)
    a_absolute=a_absolute[valid].astype(np.complex128)
    if not len(a):
        raise ValueError("RT channel has no valid propagation paths; choose another TX/RX geometry")
    order=np.lexsort((a.imag,a.real,tau));a=a[order];tau=tau[order];a_absolute=a_absolute[order]
    l_min=-tap_padding
    l_max=int(math.ceil((tau.max()-tau.min())*SAMPLE_RATE))+tap_padding
    if l_max-l_min+1>MAX_TAPS:
        raise ValueError("RT delay spread exceeds the 64-tap OFDM contract; no paths were truncated")
    taps=np.asarray(paths.taps(bandwidth=SAMPLE_RATE,l_min=l_min,l_max=l_max,
        sampling_frequency=SAMPLE_RATE,num_time_steps=1,normalize=False,
        normalize_delays=True,out_type='numpy'))[0,0,0,0,0,:].astype(np.complex128)
    energy=float(np.vdot(taps,taps).real)
    if energy<=0 or not math.isfinite(energy):
        raise ValueError("RT generated an invalid zero-energy channel")
    if gain_mode=='unit-energy':
        taps/=math.sqrt(energy)
    path_reference = None
    if gain_mode=='strongest-path':
        path_reference = strongest_path_reference(a, tau)
        taps /= complex(*path_reference['gain'])
    asset_root=Path(scene_path).parent
    assets={str(p.relative_to(asset_root)):hashlib.sha256(p.read_bytes()).hexdigest()
            for p in sorted(asset_root.rglob('*')) if p.is_file()}
    payload={
        'schema':SCHEMA,'sample_rate_hz':SAMPLE_RATE,'tap_l_min':l_min,
        'taps':_complex_pairs(taps),
        'paths':[{'delay_s':float(t),'gain':g,'gain_absolute_delay':g_abs}
                 for t,g,g_abs in zip(tau,_complex_pairs(a),_complex_pairs(a_absolute))],
        'config':{'scene':scene_name,'tx_position_m':tx_position,'rx_position_m':rx_position,
                  'frequency_hz':frequency_hz,'max_depth':max_depth,
                  'samples_per_src':samples_per_src,'seed':seed,'synthetic_array':True,
                  'los':True,'specular_reflection':True,'diffuse_reflection':False,
                  'refraction':False,'antenna_pattern':'iso','polarization':'V',
                  'deterministic':True},
        'runtime':{**{name:importlib.metadata.version(name)
                      for name in ('sionna-rt','mitsuba','drjit','numpy')},
                   'mitsuba_variant':mi.variant()},
        'scene_assets_sha256':digest(assets),
        'conversion':{'normalize_delays':True,'first_arrival_s':float(tau.min()),
                      'tap_padding':tap_padding,'gain_mode':gain_mode,
                      'phase_reference':'first-arrival CIR; absolute-delay CIR retained separately',
                      'raw_tap_energy':energy,'filter':'truncated-sinc',
                      'time_steps':1},
    }
    if path_reference is not None:
        payload['conversion']['path_reference'] = path_reference
    payload['sha256']=digest(payload)
    return validate_snapshot(payload)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--scene',default='simple_reflector')
    parser.add_argument('--tx',type=float,nargs=3,default=(-25,0.1,50),metavar=('X','Y','Z'))
    parser.add_argument('--rx',type=float,nargs=3,default=(25,0.1,50),metavar=('X','Y','Z'))
    parser.add_argument('--frequency-hz',type=float,default=2.4e9)
    parser.add_argument('--max-depth',type=int,default=3)
    parser.add_argument('--samples-per-src',type=int,default=100000)
    parser.add_argument('--seed',type=int,default=42)
    parser.add_argument('--tap-padding',type=int,default=6)
    parser.add_argument('--gain-mode',choices=GAIN_MODES,default='absolute')
    parser.add_argument('--rt-backend',choices=['cpu','cuda'],default='cpu')
    parser.add_argument('--output',type=Path,required=True)
    args=parser.parse_args()
    try:
        snapshot=generate_snapshot(scene_name=args.scene,tx_position=args.tx,rx_position=args.rx,
            frequency_hz=args.frequency_hz,max_depth=args.max_depth,
            samples_per_src=args.samples_per_src,seed=args.seed,tap_padding=args.tap_padding,
            gain_mode=args.gain_mode,rt_backend=args.rt_backend)
        save_snapshot(args.output,snapshot)
    except (ValueError,RuntimeError,OSError,importlib.metadata.PackageNotFoundError) as exc:
        parser.exit(1,f"Static RT channel unavailable: {exc}\n")
    print(json.dumps({'output':str(args.output),'path_count':len(snapshot['paths']),
                      'tap_count':len(snapshot['taps']),'sha256':snapshot['sha256'],
                      'gain_mode':args.gain_mode}))


if __name__=='__main__':
    main()
