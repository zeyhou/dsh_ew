################################################################################
# run_flow.tcl -- batch entry point template for fpga-online-upgrade.
#
# Copy this file next to your project (e.g. scripts/run_flow.tcl), edit the
# "EDIT ME" block, then run:
#
#   vivado -mode batch -nojournal -nolog -source scripts/run_flow.tcl
#
# Why a wrapper instead of -tclargs: the Windows vivado.bat shim eats -tclargs
# and ::argv arrives as the literal string "::argv", so the action scripts
# would see no options at all.
################################################################################

# ---- EDIT ME ----------------------------------------------------------------
set ROOT  [file normalize [file join [file dirname [info script]] ..]]
set SKILL ""                               ;# installed fpga-online-upgrade directory
set SRC   [file join $ROOT ax7103]         ;# manifest, RTL and XDC
set OUT   [file join $ROOT temp build upgrade]
set PART  ""                               ;# confirmed FPGA part for JTAG
set CFGMEM ""                              ;# confirmed Vivado cfgmem part for JTAG
set IP    ""                               ;# confirmed Ethernet target
set PORT  54321
set CLI   ""                               ;# optional explicit upgrade-cli.exe path
set ACTION build-golden                    ;# build-golden, build-slot, program-golden, info, upgrade-slot
set SLOT  1                                ;# target for build-slot and upgrade-slot
set IMAGE ""                               ;# BIN for program-golden or upgrade-slot
set SWITCH_IMAGE 0                         ;# allow IPROG after an authorized Ethernet write
# -----------------------------------------------------------------------------

if {$SKILL eq ""} { error "Set SKILL to the installed fpga-online-upgrade directory." }
namespace eval ::upg {}

switch -- $ACTION {
    build-golden -
    build-slot {
        set ::upg::o(-src)    $SRC
        set ::upg::o(-outdir) $OUT
        set ::upg::o(-slot)   [expr {$ACTION eq "build-golden" ? 0 : $SLOT}]
        set ::upg::o(-batch)  1
        source [file join $SKILL script actions build.tcl]
    }
    program-golden {
        if {$PART eq "" || $CFGMEM eq "" || $IMAGE eq ""} {
            error "Set PART, CFGMEM and IMAGE before programming Golden."
        }
        set ::upg::p(-bin)         $IMAGE
        set ::upg::p(-cfgmem_part) $CFGMEM
        set ::upg::p(-part)        $PART
        set ::upg::p(-boot)        1
        set ::upg::p(-batch)       1
        source [file join $SKILL script actions program.tcl]
    }
    info -
    upgrade-slot {
        if {$IP eq ""} { error "Set IP to the confirmed board address." }
        set ::upg::c(-action) info
        if {$ACTION eq "upgrade-slot"} {
            set ::upg::c(-action) upgrade
            set ::upg::c(-file) $IMAGE
            set ::upg::c(-slot) $SLOT
            set ::upg::c(-no-iprog) [expr {!$SWITCH_IMAGE}]
        }
        set ::upg::c(-ip)    $IP
        set ::upg::c(-port)  $PORT
        set ::upg::c(-cli)   $CLI
        set ::upg::c(-root)  $ROOT
        set ::upg::c(-batch) 1
        source [file join $SKILL script actions upgrade.tcl]
    }
    default { error "Unknown FPGA upgrade action: $ACTION" }
}
