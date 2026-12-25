---
id: save-to-dronedb
title: Save to DroneDB and open projects
summary: Keep a project in its DroneDB dataset and continue it on this or another computer.
category: Start here
order: 90
---
**Export ▸ Save to DroneDB** writes the project as one `.websfm` file into the dataset
it belongs to. Photos that are in the dataset are not copied into the file: it refers to
them, and they are downloaded again when the project is opened. A photo that was deleted
or changed in the dataset goes into the file.

## What the header shows
**Not saved** until the first save, **Saved** while the dataset holds the project as it is
here, **Changed** after any change, and **Conflict** when someone else changed the file in
the dataset.

## Saving
The default folder is `local_processing/` and the project's name. The depth maps are the
largest part of a project and are left out unless you include them: WebSfM calculates them
again when a step needs them. The dialog shows the size of the file both ways, and warns
you when it does not fit in your storage. With GCP marks it can also write `gcp_list.txt` beside the
file.

A file that is there already is only replaced when you choose **Replace**. A project that
was saved or opened before replaces its own file, unless a different user or tab changed
it in the meantime: then nothing is written, and you save under a new name. A canceled
upload leaves the file in the dataset as it was.

## Opening
In DroneDB, choose **Open project** on a `.websfm` file. WebSfM reads a summary from the
file first, and warns when the project is larger than this computer was tested with; it
does not start a download that the browser has no room for. When this browser already has
the project with changes, it asks which copy to keep. A referenced photo that is missing
or changed in the dataset is named, and the project opens without its pixels. A download
that stops continues the next time the project is opened.
