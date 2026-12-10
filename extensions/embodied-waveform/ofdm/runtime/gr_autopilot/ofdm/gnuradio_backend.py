"""GNU Radio frame-vector OFDM execution with isolated, bounded worker lifetime.

FEC and constellation mapping use the shared NumPy code. IFFT/CP/power,
continuous FIR channel, FFT/CP removal, pilot estimation and equalization are
executed by GNU Radio blocks. Aligned frames and zero CFO are explicit limits.
"""
from __future__ import annotations
import multiprocessing as mp
import numpy as np
from gr_autopilot.ofdm.config import OfdmConfig,FFT_SIZE
from gr_autopilot.ofdm.phy import (ChannelScenario,FRAME_SYMBOLS,prepare_burst,
    apply_channel,estimate_and_equalize,finish_burst)


def _run_gr(config,n_info_bits,scenario,seed):
    from gnuradio import gr,blocks,filter as grfilter
    prepared = prepare_burst(config,n_info_bits,seed)
    n_frame = FRAME_SYMBOLS*(FFT_SIZE+config.cp_samples)
    n_grid = FRAME_SYMBOLS*FFT_SIZE
    n_data = prepared.refs.size//len(prepared.info_frames)
    errors,diagnostics = [],[]

    class Transmit(gr.sync_block):
        def __init__(self):
            gr.sync_block.__init__(self,name="ofdm_ifft_cp_power",in_sig=[(np.complex64,n_grid)],out_sig=[(np.complex64,n_frame)])
        def work(self,inputs,outputs):
            n=min(len(inputs[0]),len(outputs[0]))
            try:
                grid=inputs[0][:n].reshape(n,FRAME_SYMBOLS,FFT_SIZE)
                wave=np.fft.ifft(grid,axis=-1,norm="ortho")
                outputs[0][:n]=(np.concatenate((wave[...,-config.cp_samples:],wave),axis=-1)*prepared.gain).reshape(n,n_frame)
            except Exception as exc:
                errors.append(str(exc));outputs[0][:n]=0
            return n

    class Receive(gr.sync_block):
        def __init__(self):
            gr.sync_block.__init__(self,name="ofdm_fft_pilot_estimate_equalize",in_sig=[(np.complex64,n_frame)],out_sig=[(np.complex64,n_data)])
        def work(self,inputs,outputs):
            n=min(len(inputs[0]),len(outputs[0]))
            try:
                frames=inputs[0][:n].reshape(n,FRAME_SYMBOLS,FFT_SIZE+config.cp_samples)
                grids=np.fft.fft(frames[...,config.cp_samples:],axis=-1,norm="ortho")
                for i,grid in enumerate(grids):
                    symbols,diag=estimate_and_equalize(grid,config)
                    outputs[0][i]=symbols;diagnostics.append(diag)
            except Exception as exc:
                errors.append(str(exc));outputs[0][:n]=0
            return n

    tb=gr.top_block()
    src=blocks.vector_source_c(prepared.grids.ravel().tolist(),False,n_grid)
    tx=Transmit()
    serialize=blocks.vector_to_stream(gr.sizeof_gr_complex,n_frame)
    channel=grfilter.fir_filter_ccc(1,list(scenario.taps))
    # Exact same noise sequence and fixed variance as the reference channel.
    _,noise=apply_channel(prepared.tx_wave,scenario,seed)
    noise_src=blocks.vector_source_c(noise.tolist(),False)
    add=blocks.add_cc()
    frame=blocks.stream_to_vector(gr.sizeof_gr_complex,n_frame)
    recv=Receive()
    sink=blocks.vector_sink_c(n_data)
    tx_sink=blocks.vector_sink_c()
    tb.connect(src,tx,serialize)
    if scenario.tap_l_min:
        # Drain the FIR with zeros, then compensate its negative-lag array offset
        # before adding the original, unchanged N-sample noise sequence.
        offset = -scenario.tap_l_min
        tail = blocks.vector_source_c([0j]*offset,False)
        append = blocks.stream_mux(gr.sizeof_gr_complex,[prepared.tx_wave.size,offset])
        skip = blocks.skiphead(gr.sizeof_gr_complex,offset)
        window = blocks.head(gr.sizeof_gr_complex,prepared.tx_wave.size)
        tb.connect(serialize,(append,0))
        tb.connect(tail,(append,1))
        tb.connect(append,channel,skip,window,(add,0))
    else:
        tb.connect(serialize,channel,(add,0))
    tb.connect(add,frame,recv,sink)
    tb.connect(noise_src,(add,1))
    tb.connect(serialize,tx_sink)
    tb.run()
    if errors:
        raise RuntimeError("GNU Radio OFDM block failed: "+"; ".join(errors))
    prepared.tx_wave=np.asarray(tx_sink.data(),dtype=np.complex128)
    if prepared.tx_wave.size!=len(prepared.info_frames)*n_frame:
        raise RuntimeError('incomplete transmit waveform')
    recovered=np.asarray(sink.data(),dtype=np.complex128).reshape(-1,n_data)
    if len(recovered)!=len(prepared.info_frames) or len(diagnostics)!=len(recovered):
        raise RuntimeError("incomplete OFDM capture; no partial success is accepted")
    return finish_burst(prepared,recovered,diagnostics,scenario,"ofdm-gnuradio",seed)


def _worker(pipe,runner,config,n_info_bits,scenario,seed):
    try:
        pipe.send((True,runner(config,n_info_bits,scenario,seed)))
    except BaseException as exc:
        pipe.send((False,f"{type(exc).__name__}: {exc}"))
    finally:
        pipe.close()


def run_gnuradio(config,n_info_bits,scenario=None,seed=101,timeout_s=90):
    return run_isolated(_run_gr, 'GNU Radio', config, n_info_bits, scenario, seed, timeout_s)


def run_isolated(runner, label, config, n_info_bits, scenario, seed, timeout_s=90):
    scenario=scenario or ChannelScenario()
    context=mp.get_context("spawn")
    parent,child=context.Pipe(duplex=False)
    process=context.Process(target=_worker,args=(child,runner,config,n_info_bits,scenario,seed),daemon=True)
    try:
        process.start();child.close()
        if not parent.poll(timeout_s):
            raise TimeoutError(f"{label} OFDM trial timed out; no metrics were graded")
        try:
            ok,data=parent.recv()
        except EOFError as exc:
            raise RuntimeError(f"{label} OFDM worker exited without result") from exc
        if not ok:
            raise RuntimeError(data)
        return data
    finally:
        parent.close();child.close()
        if process.pid is not None:
            process.join(timeout=1)
            if process.is_alive():
                process.terminate();process.join(timeout=2)
            if process.is_alive():
                process.kill();process.join(timeout=2)

