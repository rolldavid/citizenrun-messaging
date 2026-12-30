//! The key log of a server. `akd` builds the tree and the proofs; this module runs it without a
//! thread, a clock or a connection of its own.
//!
//! A job is started with its input and polled. When it needs rows it stops and says which; the host
//! reads them and polls again with the answer. The module imports nothing. If it stops for good, the
//! host drops the instance with all its jobs, and nothing was written that the host did not commit.

mod jobs;
mod store;
mod vrf;
mod wire;

use std::cell::RefCell;
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll, Waker};

use store::Mailbox;

type Outcome = Result<Vec<u8>, jobs::Failure>;

struct Job {
    work: Pin<Box<dyn Future<Output = Outcome>>>,
    mailbox: Arc<Mailbox>,
    out: Vec<u8>,
}

#[derive(Default)]
struct Jobs {
    last: u32,
    open: HashMap<u32, Job>,
}

thread_local! {
    static JOBS: RefCell<Jobs> = RefCell::default();
}

const ASKS: u32 = 0;
const DONE: u32 = 1;
const FAILED: u32 = 2;

/// Memory for the input of a job or an answer. `log_start` and `log_poll` take it back.
#[no_mangle]
pub extern "C" fn log_memory(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len].into_boxed_slice()).cast()
}

/// # Safety
/// `at` and `len` are those of one `log_memory` that nobody took back yet.
unsafe fn take(at: *mut u8, len: usize) -> Vec<u8> {
    Box::from_raw(std::ptr::slice_from_raw_parts_mut(at, len)).into_vec()
}

/// # Safety
/// As `take`.
#[no_mangle]
pub unsafe extern "C" fn log_start(at: *mut u8, len: usize) -> u32 {
    let input = take(at, len);
    let mailbox = Arc::new(Mailbox::default());
    let work = Box::pin(jobs::run(input, mailbox.clone()));
    JOBS.with_borrow_mut(|jobs| {
        jobs.last = jobs.last.wrapping_add(1);
        jobs.open.insert(
            jobs.last,
            Job {
                work,
                mailbox,
                out: Vec::new(),
            },
        );
        jobs.last
    })
}

/// Goes on with a job. The answer is empty at the first call.
///
/// # Safety
/// As `take`, and `job` comes from `log_start` and has not ended.
#[no_mangle]
pub unsafe extern "C" fn log_poll(job: u32, at: *mut u8, len: usize) -> u32 {
    let answer = take(at, len);
    let mut open = JOBS
        .with_borrow_mut(|jobs| jobs.open.remove(&job))
        .expect("a job is polled only while it is open");
    open.mailbox.put(answer);
    let state = match open
        .work
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()))
    {
        Poll::Pending => {
            open.out = open.mailbox.question();
            ASKS
        }
        Poll::Ready(Ok(out)) => {
            open.out = out;
            DONE
        }
        Poll::Ready(Err(failure)) => {
            open.out = vec![failure as u8];
            FAILED
        }
    };
    JOBS.with_borrow_mut(|jobs| jobs.open.insert(job, open));
    state
}

#[no_mangle]
pub extern "C" fn log_out(job: u32) -> *const u8 {
    JOBS.with_borrow(|jobs| {
        jobs.open
            .get(&job)
            .map_or(std::ptr::null(), |job| job.out.as_ptr())
    })
}

#[no_mangle]
pub extern "C" fn log_out_len(job: u32) -> usize {
    JOBS.with_borrow(|jobs| jobs.open.get(&job).map_or(0, |job| job.out.len()))
}

#[no_mangle]
pub extern "C" fn log_end(job: u32) {
    JOBS.with_borrow_mut(|jobs| jobs.open.remove(&job));
}
