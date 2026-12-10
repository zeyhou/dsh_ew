################################################################################
# program.tcl -- JTAG programming of the configuration flash for the
#                FPGA online-upgrade skill.
#
# Programs one flash BIN at the start of the device (golden image at 0x0), then
# optionally reads the flash back and/or boots the FPGA from it.
#
# Options (all optional except -bin):
#   -bin <file>          BIN produced by build.tcl (write_cfgmem -format BIN)
#   -cfgmem_part <name>  Vivado cfgmem part. default mx25l51245g-spi-x1_x2_x4
#   -url <host:port>     hw_server URL. default localhost:3121
#   -part <part>         expected FPGA part; mismatch is an error, not a warning
#   -erase <0|1>         PROGRAM.ERASE. default 1
#                        (erases only the file's address range, because
#                         PROGRAM.ADDRESS_RANGE=use_file -- NOT the whole chip)
#   -blank <0|1>         PROGRAM.BLANK_CHECK. default 0
#   -verify <0|1>        PROGRAM.VERIFY. default 1
#   -readback <0|1>      read the flash back to -readback-out after programming.
#                        default 0 (64 MB over JTAG takes minutes)
#   -readback-out <f>    readback file. default <bin-dir>/<bin-stem>_readback.bin
#   -boot <0|1>          boot_hw_device after programming (FPGA reconfigures from
#                        flash, so the golden design starts without a power cycle)
#   -batch <0|1>         exit the process 0/1 when finished. default 0
#
# Two ways to run:
#   A) batch -- do NOT pass -tclargs (the vivado.bat wrapper eats it); write a
#      wrapper tcl that sets the presets, like template/run_flow.tcl, then:
#      vivado -mode batch -nojournal -nolog -source <wrapper>.tcl
#   B) inside a live Vivado / vivado-mcp session (no -batch => no exit):
#      namespace eval ::upg {}
#      set ::upg::p(-bin) "E:/.../eth_upgrade_top_slot0.bin"
#      set ::upg::p(-boot) 1
#      source .../fpga-online-upgrade/script/actions/program.tcl
#
# Prints "=== UPG_PROGRAM_SUMMARY ===" ending with UPG_STATUS=OK|FAIL.
################################################################################

namespace eval ::upg {}

foreach {k v} {
    -bin "" -cfgmem_part "mx25l51245g-spi-x1_x2_x4" -url "localhost:3121" -part ""
    -erase 1 -blank 0 -verify 1 -readback 0 -readback-out "" -boot 0 -batch 0
} {
    if {![info exists ::upg::p($k)]} { set ::upg::p($k) $v }
}

proc ::upg::log {msg} { puts "\[upg\] $msg" }

proc ::upg::usage {} {
    return "usage: -bin <file> \[-cfgmem_part <name>\] \[-url <host:port>\] \[-part <part>\] \[-erase 0|1\] \[-blank 0|1\] \[-verify 0|1\] \[-readback 0|1\] \[-readback-out <file>\] \[-boot 0|1\] \[-batch 0|1\]"
}

proc ::upg::parse_argv {} {
    if {![info exists ::argv] || [llength ::argv] == 0} { return }
    set first [lindex ::argv 0]
    if {![info exists ::upg::p($first)]} {
        if {[llength ::argv]} { ::upg::log "ignoring foreign ::argv: [join ::argv { }]" }
        return
    }
    set i 0
    while {$i < [llength ::argv]} {
        set k [lindex ::argv $i]
        if {![info exists ::upg::p($k)]} { error "unknown option '$k'. [::upg::usage]" }
        incr i
        if {$i >= [llength ::argv]} { error "option '$k' needs a value. [::upg::usage]" }
        set ::upg::p($k) [lindex ::argv $i]
        incr i
    }
}

proc ::upg::prog {svar} {
    upvar 1 $svar s

    set bin $::upg::p(-bin)
    if {$bin eq ""} { error "no -bin. [::upg::usage]" }
    set bin [file normalize $bin]
    if {![file isfile $bin]} { error "BIN not found: $bin" }
    dict set s bin $bin
    dict set s bin_bytes [file size $bin]
    ::upg::log "bin $bin ([file size $bin] bytes)"
    if {[file size $bin] == 0} { error "BIN is empty: $bin" }

    # ---- hardware manager --------------------------------------------------
    ::upg::log "stage 1/5 open hardware manager"
    open_hw_manager
    # Idempotent for agent sessions: re-sourcing must not fail just because the
    # cable is already connected.
    if {[llength [get_hw_servers]] == 0} {
        if {[catch {connect_hw_server -url $::upg::p(-url)} e]} {
            error "connect_hw_server -url $::upg::p(-url) failed: $e (is the cable attached and hw_server reachable?)"
        }
    } else {
        ::upg::log "hw_server already connected, reusing: [get_hw_servers]"
    }
    set cur ""
    catch { set cur [current_hw_target] }
    if {$cur eq ""} { open_hw_target } else { ::upg::log "hw_target already open: $cur" }
    set devs [get_hw_devices]
    if {[llength $devs] != 1} {
        error "expected exactly one hw_device on the target, found [llength $devs]: $devs"
    }
    set dev [lindex $devs 0]
    current_hw_device $dev
    refresh_hw_device -update_hw_probes false $dev
    dict set s hw_device $dev
    ::upg::log "hw_device $dev"

    # A wrong part means the wrong board / wrong cable target: refuse to write.
    set devpart [get_property PART $dev]
    dict set s hw_part $devpart
    ::upg::log "hw part $devpart"
    # JTAG reports the device only (e.g. xc7a100t), not the ordering part with
    # package/speed (xc7a100tfgg484-2), so require the reported device to be a
    # prefix of the expected part. That still refuses a wrong device (xc7a35t).
    if {$::upg::p(-part) ne ""} {
        set dp [string tolower $devpart]
        set ep [string tolower $::upg::p(-part)]
        if {![string equal $dp $ep] && [string first $dp $ep] != 0} {
            error "hardware part mismatch: device reports '$devpart', expected '$::upg::p(-part)'"
        }
    }

    # ---- cfgmem ------------------------------------------------------------
    ::upg::log "stage 2/5 attach cfgmem $::upg::p(-cfgmem_part)"
    # Reuse an existing cfgmem object instead of attaching a second one. The
    # object list must be fetched as objects: PROGRAM.HW_CFGMEM returns a string
    # that goes stale when the target is re-opened after a power cycle.
    set cms [get_hw_cfgmems -quiet]
    if {[llength $cms] > 0} {
        set cm [lindex $cms 0]
        ::upg::log "reusing cfgmem object $cm"
    } else {
        set parts [get_cfgmem_parts $::upg::p(-cfgmem_part)]
        if {[llength $parts] == 0} {
            error "cfgmem part '$::upg::p(-cfgmem_part)' is not known to this Vivado installation"
        }
        if {[llength $parts] > 1} { ::upg::log "WARNING [llength $parts] cfgmem parts match, using [lindex $parts 0]" }
        create_hw_cfgmem -hw_device $dev [lindex $parts 0]
        set cms [get_hw_cfgmems -quiet]
        if {[llength $cms] == 0} { error "create_hw_cfgmem did not attach a cfgmem to $dev" }
        set cm [lindex $cms 0]
    }
    dict set s cfgmem $cm
    ::upg::log "cfgmem $cm"

    set_property PROGRAM.FILES [list $bin] $cm
    # use_file: only the address space this file needs -- the rest of the flash
    # (in particular the other slots and the journal) is left alone.
    set_property PROGRAM.ADDRESS_RANGE use_file $cm
    # XAPP586 (Programming the SPI Flash - Vivado Tools Tcl Batch File Example)
    # requires the flash-access design to be loaded into the FPGA before the
    # flash is driven; otherwise the SPI pins are undriven and the tool fails
    # with [Labtools 27-3347] Failure to set flash parameters.
    set_property PROGRAM.UNUSED_PIN_TERMINATION pull-none $cm
    ::upg::log "stage 3/5 load flash-access design (program_hw_devices)"
    if {[catch {program_hw_devices $dev} e]} {
        error "program_hw_devices (flash access design) failed: $e"
    }
    refresh_hw_device -update_hw_probes false $dev

    set_property PROGRAM.BLANK_CHECK $::upg::p(-blank) $cm
    set_property PROGRAM.CFG_PROGRAM 1 $cm
    set_property PROGRAM.VERIFY $::upg::p(-verify) $cm
    set_property PROGRAM.ERASE $::upg::p(-erase) $cm
    ::upg::log "erase=$::upg::p(-erase) blank=$::upg::p(-blank) verify=$::upg::p(-verify) range=use_file"

    # ---- program -----------------------------------------------------------
    ::upg::log "stage 4/5 program_hw_cfgmem (this is the long stage)"
    if {[catch {program_hw_cfgmem -hw_cfgmem $cm} e]} {
        error "program_hw_cfgmem failed: $e"
    }
    ::upg::log "program_hw_cfgmem done"

    if {$::upg::p(-readback) ne "0"} {
        set rb $::upg::p(-readback-out)
        if {$rb eq ""} {
            set rb [file join [file dirname $bin] "[file rootname [file tail $bin]]_readback.bin"]
        }
        set rb [file normalize $rb]
        ::upg::log "readback_hw_cfgmem -> $rb"
        if {[catch {readback_hw_cfgmem -file $rb -hw_cfgmem $cm} e]} {
            error "readback_hw_cfgmem failed: $e"
        }
        dict set s readback $rb
        dict set s readback_bytes [file size $rb]
        ::upg::log "readback $rb ([file size $rb] bytes)"
    }

    # ---- boot from flash ---------------------------------------------------
    if {$::upg::p(-boot) ne "0"} {
        ::upg::log "stage 5/5 boot_hw_device (FPGA reconfigures from flash)"
        if {[catch {boot_hw_device $dev} e]} {
            error "boot_hw_device failed: $e"
        }
        dict set s booted 1
    }
    return
}

proc ::upg::print_summary {s fatal} {
    puts "=== UPG_PROGRAM_SUMMARY ==="
    foreach k {bin bin_bytes hw_device hw_part cfgmem readback readback_bytes booted} {
        if {[dict exists $s $k]} { puts "$k=[dict get $s $k]" }
    }
    if {$fatal ne ""} { puts "error=$fatal" }
    puts "UPG_STATUS=[expr {$fatal eq "" ? {OK} : {FAIL}}]"
    puts "=== END UPG_PROGRAM_SUMMARY ==="
}

proc ::upg::main {} {
    ::upg::parse_argv
    set rc 0
    set fatal ""
    set s [dict create]
    if {[catch {::upg::prog s} fatal]} {
        puts "ERROR: $fatal"
        set rc 1
    }
    ::upg::print_summary $s $fatal
    if {$::upg::p(-batch) ne "0"} { exit $rc }
    # Non-batch (agent session): still surface failure as a Tcl error, otherwise
    # the caller sees exit_code 0 and assumes the flash was written.
    if {$rc != 0} { error "UPG_STATUS=FAIL: $fatal" }
    return $rc
}

::upg::main
