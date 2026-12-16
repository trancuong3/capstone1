//! ViRead's small, synchronous WASM adapter for Earshot 2.0 (16 kHz mono).
//! One module instance per input stream. There are no file or network imports.
use earshot::{Detector, FRAME_SIZE};
use std::cell::RefCell;

thread_local! {
    static INPUT: RefCell<[f32; FRAME_SIZE]> = const { RefCell::new([0.; FRAME_SIZE]) };
    static DETECTOR: RefCell<Detector> = RefCell::new(Detector::default());
}

#[unsafe(no_mangle)]
pub extern "C" fn input() -> *mut f32 {
    INPUT.with_borrow_mut(|frame| frame.as_mut_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn reset() {
    INPUT.with_borrow_mut(|frame| frame.fill(0.));
    DETECTOR.with_borrow_mut(|detector| detector.reset());
}

#[unsafe(no_mangle)]
pub extern "C" fn predict() -> f32 {
    DETECTOR.with_borrow_mut(|detector| {
        INPUT.with_borrow(|frame| detector.predict(&frame[..]).as_f32())
    })
}
