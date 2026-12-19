# uploadSampleCapture.js: testing tool that pretends to be berk's side of the 
#       Raspberry Pi.

# Convert tifs to png
python scripts/convertSampleFolders.py ./berk_samples

node scripts/uploadSampleCapture.js ./20261102T180000Z --zone z1 --now
node scripts/sendFakeTelemetry.js --count 20 --interval 5 --moisture 60

# Running all 7
for d in ./data/corn/2026*Z; do node scripts/uploadSampleCapture.js "$d" --zone z1 --now; sleep 2; done

#--zone z1 says which plant the capture is for. His data doesn’t say, so you 
#       have to supply it for testing.
#--now rewrites the capture’s time to the current time. His sample is from 
#       18:00 UTC, so without this it falls outside the detail page’s 
#       last-2-hours window and you wouldn’t see it there.